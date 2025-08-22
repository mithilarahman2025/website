/* TempMail Pro — Real Mail.tm API integration (vanilla JS)
   - Creates account -> gets token -> lists messages -> shows details -> delete message/account
   - Rate limit safe: simple queue (>=125ms)
   - Minimal sanitization for remote HTML
*/

(() => {
    'use strict';
  
    // ---------- Query Helpers ----------
    const $  = (s) => document.querySelector(s);
    const fmt = (d) => new Date(d).toLocaleString();
  
    // ---------- DOM ----------
    let themeToggle, emailText, copyBtn, newEmailBtn, refreshBtn, deleteBtn, autoRefreshBtn;
    let inboxContainer, emailCount, clearBtn;
    let emailModal, modalClose, modalSubject, modalSender, modalTime, modalBody;
    let deleteModal, deleteModalClose, deleteEmailText, cancelDelete, confirmDelete;
    let extendBtn, expiryTimer; // (optional UI present in your HTML)
    let toastEl;
  
    // Create toast if missing
    function ensureToast() {
      toastEl = $('#toast');
      if (!toastEl) {
        toastEl = document.createElement('div');
        toastEl.id = 'toast';
        toastEl.className = 'toast';
        const inner = document.createElement('div');
        inner.className = 'toast-message';
        toastEl.appendChild(inner);
        document.body.appendChild(toastEl);
      } else if (!toastEl.querySelector('.toast-message')) {
        const inner = document.createElement('div');
        inner.className = 'toast-message';
        toastEl.appendChild(inner);
      }
    }
    function showToast(msg) {
      ensureToast();
      toastEl.querySelector('.toast-message').textContent = msg;
      toastEl.classList.add('show');
      setTimeout(() => toastEl.classList.remove('show'), 3000);
    }
  
    // ---------- API client ----------
    const API = {
      base: 'https://api.mail.tm',
      token: null,
      accountId: null,
      address: null,
      password: null,
  
      // 8 QPS => 125ms gap
      _queue: Promise.resolve(),
      _gap(ms=125){ return new Promise(r=>setTimeout(r, ms)); },
      async _q(task) {
        const prev = this._queue;
        let res;
        this._queue = (async () => {
          await prev;
          res = await task();
          await this._gap(125);
        })();
        await this._queue;
        return res;
      },
  
      async _request(path, opts={}, retry=0) {
        return this._q(async () => {
          const headers = Object.assign({'Content-Type':'application/json'}, opts.headers || {});
          // Bearer for everything except /accounts, /token, /domains
          if (this.token && !path.startsWith('/domains') && path !== '/accounts' && path !== '/token') {
            headers['Authorization'] = `Bearer ${this.token}`;
          }
          const res = await fetch(this.base + path, Object.assign({}, opts, { headers }));
  
          if (res.status === 401 && retry === 0 && this.address && this.password) {
            // try one re-login
            await this.login(this.address, this.password).catch(()=>{});
            return this._request(path, opts, 1);
          }
          if (res.status === 429 && retry < 5) {
            const backoff = Math.min(1000*Math.pow(2,retry), 8000) + Math.floor(Math.random()*300);
            showToast('Rate limited. Retrying…');
            await new Promise(r=>setTimeout(r, backoff));
            return this._request(path, opts, retry+1);
          }
  
          if (!res.ok) {
            const text = await res.text().catch(()=> '');
            const err = new Error(`HTTP ${res.status} ${text || res.statusText}`);
            err.status = res.status;
            throw err;
          }
          if (res.status === 204) return null;
          return res.json();
        });
      },
  
      async getDomains() {
        const d = await this._request('/domains');
        return (d && d['hydra:member']) || [];
      },
  
      async createAccount() {
        // pick random active domain
        const domains = await this.getDomains();
        const active = domains.filter(d=>d.isActive);
        if (!active.length) throw new Error('No active domains available');
        const domain = active[Math.floor(Math.random()*active.length)].domain;
  
        const user = 'u' + Math.random().toString(36).slice(2, 10);
        const address = `${user}@${domain}`;
        const password = crypto.getRandomValues(new Uint32Array(4)).join('-');
  
        await this._request('/accounts', { method:'POST', body: JSON.stringify({ address, password }) });
        await this.login(address, password);
        this.address = address;
        this.password = password;
        persistState();
        return address;
      },
  
      async login(address, password) {
        const t = await this._request('/token', { method:'POST', body: JSON.stringify({ address, password }) });
        this.token = t.token;
        const me = await this._request('/me');
        this.accountId = me.id;
        persistState();
      },
  
      async listMessages(page=1) {
        const d = await this._request(`/messages?page=${page}&sort=createdAt&order=desc`);
        return (d && d['hydra:member']) || [];
      },
  
      async getMessage(id) {
        return this._request(`/messages/${id}`);
      },
  
      async deleteMessage(id) {
        await this._request(`/messages/${id}`, { method:'DELETE' });
      },
  
      async deleteAccount() {
        if (!this.accountId) return;
        await this._request(`/accounts/${this.accountId}`, { method:'DELETE' });
        this.token = this.accountId = this.address = this.password = null;
        persistState();
      }
    };
  
    // ---------- Minimal HTML sanitizer ----------
    function sanitizeHTML(partsArray) {
      const html = Array.isArray(partsArray) ? partsArray.join('\n') : (partsArray || '');
      const doc = document.implementation.createHTMLDocument('');
      doc.body.innerHTML = html;
      doc.querySelectorAll('script, iframe, object, embed, link[rel="import"]').forEach(n => n.remove());
      doc.querySelectorAll('*').forEach(el => {
        [...el.attributes].forEach(a => {
          const name = a.name.toLowerCase();
          if (name.startsWith('on')) el.removeAttribute(a.name);
          if ((name === 'src' || name === 'href') && /^javascript:/i.test(a.value)) el.removeAttribute(a.name);
        });
      });
      return doc.body.innerHTML;
    }
  
    // ---------- State persistence (plain; you can encrypt later) ----------
    function persistState() {
      const data = {
        address: API.address, password: API.password, token: API.token, accountId: API.accountId
      };
      localStorage.setItem('tmp_state', JSON.stringify(data));
    }
    function restoreState() {
      try {
        const raw = localStorage.getItem('tmp_state');
        if (!raw) return false;
        const d = JSON.parse(raw);
        API.address = d.address || null;
        API.password = d.password || null;
        API.token = d.token || null;
        API.accountId = d.accountId || null;
        return !!API.token;
      } catch { return false; }
    }
  
    // ---------- UI helpers ----------
    function setEmailAddress(addr) {
      if (emailText) emailText.textContent = addr || '—';
      if (deleteEmailText) deleteEmailText.textContent = addr || '';
    }
  
    function renderInbox(items) {
      emailCount && (emailCount.textContent = `${items.length} email${items.length!==1?'s':''}`);
      if (!items.length) {
        inboxContainer.innerHTML = `
          <div class="empty-inbox">
            <div class="empty-icon">📭</div>
            <p>No emails yet</p>
            <span>Emails will appear here automatically</span>
          </div>`;
        return;
      }
      inboxContainer.innerHTML = items.map((m, i) => `
        <div class="email-item" data-id="${m.id}">
          <div class="email-header">
            <div class="email-sender">${escapeHTML(m.from?.address || 'unknown')}</div>
            <div class="email-time" title="${m.createdAt}">${relTime(m.createdAt)}</div>
          </div>
          <div class="email-subject">${escapeHTML(m.subject || '(no subject)')}</div>
          <div class="email-preview">${escapeHTML(m.intro || '')}</div>
        </div>
      `).join('');
  
      // open details
      inboxContainer.querySelectorAll('.email-item').forEach(div => {
        div.addEventListener('click', async () => {
          const id = div.getAttribute('data-id');
          try {
            const msg = await API.getMessage(id);
            openMessageModal(msg);
          } catch (e) {
            showToast(mapError(e));
          }
        });
      });
    }
  
    function openMessageModal(msg) {
      if (modalSubject) modalSubject.textContent = msg.subject || '(no subject)';
      if (modalSender)  modalSender.textContent  = msg.from?.address || 'unknown';
      if (modalTime)    modalTime.textContent    = fmt(msg.createdAt);
      if (modalBody) {
        if (msg.html && msg.html.length) {
          modalBody.innerHTML = sanitizeHTML(msg.html);
        } else {
          modalBody.textContent = msg.text || '(no content)';
        }
      }
      if (emailModal) emailModal.classList.add('show');
    }
    function closeMessageModal(){ emailModal && emailModal.classList.remove('show'); }
  
    function escapeHTML(s=''){ return String(s).replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
    function relTime(ts){ const d=(Date.now()-new Date(ts).getTime())/1000; if(d<60)return Math.floor(d)+'s ago'; if(d<3600)return Math.floor(d/60)+'m ago'; if(d<86400)return Math.floor(d/3600)+'h ago'; return Math.floor(d/86400)+'d ago'; }
  
    // ---------- Actions ----------
    async function ensureAccount() {
      // if we restored token, just reuse; otherwise create
      if (!restoreState() || !API.token) {
        showToast('Creating temp email…');
        const addr = await API.createAccount();
        setEmailAddress(addr);
      } else {
        setEmailAddress(API.address);
        showToast('Session restored');
      }
    }
  
    async function doRefresh() {
      try {
        const items = await API.listMessages();
        renderInbox(items);
        showToast('Inbox refreshed');
      } catch (e) {
        showToast(mapError(e));
      }
    }
  
    async function doNewEmail() {
      try {
        await API.deleteAccount().catch(()=>{});
        const addr = await API.createAccount();
        setEmailAddress(addr);
        renderInbox([]);
        showToast('New email created');
      } catch (e) {
        showToast(mapError(e));
      }
    }
  
    async function doDeleteEmail() {
      try {
        await API.deleteAccount();
        const addr = await API.createAccount();
        setEmailAddress(addr);
        renderInbox([]);
        showToast('Email deleted & regenerated');
      } catch (e) {
        showToast(mapError(e));
      }
    }
  
    function copyAddress() {
      if (!API.address) return;
      navigator.clipboard.writeText(API.address).then(
        ()=> showToast('Copied address'),
        ()=> showToast('Copy failed')
      );
    }
  
    // auto-refresh toggle (fetch list every 30s)
    let autoTimer = null, autoOn = false;
    function toggleAuto() {
      autoOn = !autoOn;
      if (autoOn) {
        autoRefreshBtn && (autoRefreshBtn.classList.add('active'), autoRefreshBtn.innerHTML = '<span class="btn-icon">⏸️</span><span class="btn-text">Stop Auto-refresh</span>');
        autoTimer = setInterval(doRefresh, 30000);
        showToast('Auto-refresh ON (30s)');
      } else {
        autoRefreshBtn && (autoRefreshBtn.classList.remove('active'), autoRefreshBtn.innerHTML = '<span class="btn-icon">⏰</span><span class="btn-text">Start Auto-refresh</span>');
        clearInterval(autoTimer); autoTimer = null;
        showToast('Auto-refresh OFF');
      }
    }
  
    // ---------- Errors ----------
    function mapError(e) {
      const s = e.status || 0;
      if (s===400 || s===422) return 'Invalid request.';
      if (s===401) return 'Unauthorized / session expired.';
      if (s===404) return 'Not found.';
      if (s===429) return 'Too many requests (rate limited).';
      if (s>=500) return 'Server error.';
      return e.message || 'Something went wrong.';
    }
  
    // ---------- Wire up ----------
    document.addEventListener('DOMContentLoaded', async () => {
      // pick needed elements from your page structure (ids come from your index.html) :contentReference[oaicite:3]{index=3}
      themeToggle      = $('#themeToggle');
      emailText        = $('#emailText');
      copyBtn          = $('#copyBtn');
      newEmailBtn      = $('#newEmailBtn');
      refreshBtn       = $('#refreshBtn');
      deleteBtn        = $('#deleteBtn');
      autoRefreshBtn   = $('#autoRefreshBtn');
      inboxContainer   = $('#inboxContainer');
      emailCount       = $('#emailCount');
      clearBtn         = $('#clearBtn');
  
      emailModal       = $('#emailModal');
      modalClose       = $('#modalClose');
      modalSubject     = $('#modalSubject');
      modalSender      = $('#modalSender');
      modalTime        = $('#modalTime');
      modalBody        = $('#modalBody');
  
      deleteModal      = $('#deleteModal');
      deleteModalClose = $('#deleteModalClose');
      deleteEmailText  = $('#deleteEmailText');
      cancelDelete     = $('#cancelDelete');
      confirmDelete    = $('#confirmDelete');
  
      extendBtn        = $('#extendBtn');
      expiryTimer      = $('#expiryTimer');
  
      ensureToast();
  
      // events
      themeToggle   && themeToggle.addEventListener('click', () => {
        const isDark = document.body.classList.contains('dark-theme');
        document.body.classList.toggle('dark-theme', !isDark);
        document.body.classList.toggle('light-theme', isDark);
      });
      copyBtn       && copyBtn.addEventListener('click', copyAddress);
      newEmailBtn   && newEmailBtn.addEventListener('click', doNewEmail);
      refreshBtn    && refreshBtn.addEventListener('click', doRefresh);
      deleteBtn     && deleteBtn.addEventListener('click', () => {
        // show confirm modal if present; otherwise delete directly
        if (deleteModal) {
          deleteEmailText && (deleteEmailText.textContent = API.address || '');
          deleteModal.classList.add('show');
        } else {
          doDeleteEmail();
        }
      });
      autoRefreshBtn && autoRefreshBtn.addEventListener('click', toggleAuto);
      clearBtn      && clearBtn.addEventListener('click', () => { renderInbox([]); emailCount && (emailCount.textContent='0 emails'); });
  
      modalClose        && modalClose.addEventListener('click', ()=> emailModal.classList.remove('show'));
      deleteModalClose  && deleteModalClose.addEventListener('click', ()=> deleteModal.classList.remove('show'));
      cancelDelete      && cancelDelete.addEventListener('click', ()=> deleteModal.classList.remove('show'));
      confirmDelete     && confirmDelete.addEventListener('click', async ()=> { deleteModal.classList.remove('show'); await doDeleteEmail(); });
  
      // init
      try {
        await ensureAccount();
        await doRefresh();
      } catch(e) {
        showToast(mapError(e));
      }
  
      // optional: expiry UI tick if তুমি index-এ রেখেছ
      if (expiryTimer) {
        let left = 600; // 10 min
        setInterval(() => {
          left = Math.max(0, left-1);
          const m = Math.floor(left/60), s = (left%60).toString().padStart(2,'0');
          expiryTimer.textContent = `${m}:${s}`;
          if (left===0) { showToast('New email generated'); doNewEmail(); left=600; }
        }, 1000);
      }
  
      // PWA SW (তোমার sw.js ইতিমধ্যেই স্ট্যাটিক শেল ক্যাশ করছে) :contentReference[oaicite:4]{index=4}
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('sw.js').catch(()=>{});
      }
    });
  })();
  