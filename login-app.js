
  import { auth, db, centralFunctions, defaultFirebaseConfig } from './firebase-config.js';
  import { initializeApp, getApp } from "https://www.gstatic.com/firebasejs/10.11.0/firebase-app.js";
  import {
    signInWithEmailAndPassword,
    signOut,
    onAuthStateChanged,
    sendPasswordResetEmail,
    setPersistence,
    browserLocalPersistence,
    browserSessionPersistence,
    GoogleAuthProvider,
    signInWithPopup,
    signInWithCustomToken,
    getAuth
  } from "https://www.gstatic.com/firebasejs/10.11.0/firebase-auth.js";
  import {
    doc, setDoc, getDoc, updateDoc, serverTimestamp, Timestamp, getFirestore,
    collection, getDocs, query, limit
  } from "https://www.gstatic.com/firebasejs/10.11.0/firebase-firestore.js";
  import { httpsCallable, getFunctions } from "https://www.gstatic.com/firebasejs/10.11.0/firebase-functions.js";
  import { detectCountry, flowModeForCountry, ensureFlowClaims, routeAfterGate } from './geo.js';

  console.log('[Nivelato] Cargando backend... imports listos, inicializando');

  // Correo de bienvenida: la app lo pide explícito tras el signup para que
  // Restablecer contraseña: primero el flujo propio (remitente
  // noreply@nivelatolabs.com); si la cuenta vive en un backend propio,
  // el servidor central no la conoce y caemos al correo default de Firebase.
  async function doForgotPassword() {
    const t = window.nivT;
    const email = prompt(t('forgot_prompt'));
    if (!email || !email.trim()) return;
    try {
      await httpsCallable(centralFunctions, 'requestPasswordReset')({ email: email.trim() });
      alert(t('forgot_sent'));
    } catch (err) {
      if (err.code === 'functions/not-found') {
        try {
          await sendPasswordResetEmail(auth, email.trim());
          alert(t('forgot_sent'));
        } catch (e2) {
          alert(t('forgot_failed') + friendlyError(e2.code));
        }
      } else {
        alert(t('forgot_failed') + (err.message || t('forgot_unknown')));
      }
    }
  }

  window.__nivelatoBooted = true;
  console.log('[Nivelato] Cargando backend... Firebase listo');
  console.log('[Nivelato] Backend listo');
  // If the watchdog banner fired on a slow connection but we booted anyway,
  // remove it — the page is fully functional now.
  var bw = document.getElementById('boot-warn');
  if (bw) bw.remove();

  // ---- Geo-gated UI (spec §6) ----
  // "are you in puerto rico?" — the page needs to know. it ALWAYS needs to know.
  // The default form is static HTML above, so geo NEVER gates first paint.
  // Geo resolves in the background after paint; if the real flow differs from
  // what's rendered, the UI is swapped then. Enforcement stays server-side
  // in the flowGate callable — the client lookup is routing-only, so
  // render-first is safe. Unknown geo → external (§6.3).
  // Web login QGC mode is enabled: PR visitors get the company domain
  // selector and QGC flows per the company login redesign (Oct 2026).
  // Enforcement stays server-side in the flowGate callable.
  const WEB_LOGIN_GENERIC = false;
  function flowFromCookie() {
    if (WEB_LOGIN_GENERIC) return 'external';
    const m = document.cookie.match(/(?:^|;\s*)nl_flow=(qgi|external)/);
    return m ? m[1] : null;
  }

  // QGC device trust: once a device signs in successfully in QGC mode, it is
  // remembered in localStorage. On later visits the flag forces QGC mode
  // directly, skipping geo-detection entirely (covers iCloud Private Relay
  // and VPN cases where geo fails but the device already proved it is QGC).
  // Device-level trust: never cleared on sign-out, only on storage clear.
  const QGC_AUTHED_KEY = 'nivelato_qgc_authed';
  function qgcAuthed() {
    try { return localStorage.getItem(QGC_AUTHED_KEY) === '1'; } catch (_) { return false; }
  }
  function markQgcAuthed() {
    try { localStorage.setItem(QGC_AUTHED_KEY, '1'); } catch (_) { /* ignore */ }
  }

  // Travel grant: a QGC-trusted device outside PR can get 30 days of QGC
  // mode via an email verification link. The grant of record lives on the
  // account (users/{uid}.travelGrant, written server-side by
  // redeemTravelVerification); the localStorage timestamp is only a
  // per-device cache of it, refreshed whenever the server value is read.
  // Page load enables QGC mode when the device is trusted AND (the cached
  // grant is still in the future OR geo says PR). The sign-in detour check
  // (companyNeedsTravel) consults the server-side grant, so a grant earned
  // on one device is honored on a new device or browser once the user
  // signs in. Being back in PR makes the grant redundant, so it never
  // needs explicit clearing. (Reworked 2026-11-09: the account, not the
  // browser, is now the source of truth.)
  const QGC_TRAVEL_KEY = 'nivelato_qgc_travel_until';
  var _travelGrantUntilCache = 0; // server-confirmed grant expiry (epoch ms), this page session
  function grantMs(v) {
    if (typeof v === 'number') return v;
    if (v && typeof v.toMillis === 'function') { try { return v.toMillis(); } catch (_) { return 0; } }
    return 0;
  }
  function qgcTravelValid() {
    if (_travelGrantUntilCache > Date.now()) return true;
    try { return parseInt(localStorage.getItem(QGC_TRAVEL_KEY) || '0', 10) > Date.now(); }
    catch (_) { return false; }
  }
  function storeTravelGrant(validUntilMs) {
    var ms = grantMs(validUntilMs);
    if (ms > _travelGrantUntilCache) _travelGrantUntilCache = ms;
    try { localStorage.setItem(QGC_TRAVEL_KEY, String(ms)); } catch (_) { /* ignore */ }
  }
  // Server-side grant check for a signed-in user: reads their own user doc
  // (the same getDoc path postAuthRedirect already uses). A valid server
  // grant refreshes both local caches via storeTravelGrant and returns
  // true. A read failure falls back to the local cache only (fail soft,
  // like the rest of this page's doc reads). Checked at most once per uid
  // per page session; a grant redeemed later in the session still lands
  // through storeTravelGrant, which the cached path consults live.
  var _serverGrantCheckedFor = null;
  async function serverTravelGrantValid(uid) {
    if (!uid) return false;
    if (_serverGrantCheckedFor === uid) return qgcTravelValid();
    _serverGrantCheckedFor = uid;
    try {
      var snap = await getDoc(doc(db, 'users', uid));
      var data = snap && snap.exists() ? snap.data() : null;
      var ms = data && data.travelGrant ? grantMs(data.travelGrant.validUntil) : 0;
      if (ms > Date.now()) { storeTravelGrant(ms); return true; }
    } catch (_) { /* ignore: local cache stands */ }
    return qgcTravelValid();
  }
  async function travelGrantValidFor(uid) {
    if (qgcTravelValid()) return true;
    return serverTravelGrantValid(uid);
  }

  // ---- "Cuentas usadas" (used-accounts picker, mockup) ----
  // the lineup of everyone who's ever typed a password here. no snitching.
  // Successful logins are remembered in localStorage (email + display name
  // + kind). Tapping a pill pre-fills the email and focuses the password
  // field; a QGC account also forces QGC mode. Most-recent-first, capped.
  const USED_ACCOUNTS_KEY = 'nivelato_used_accounts';
  const MAX_USED_ACCOUNTS = 5;
  function getUsedAccounts() {
    try {
      const raw = localStorage.getItem(USED_ACCOUNTS_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr.filter(function (a) { return a && a.email; }) : [];
    } catch (_) { return []; }
  }
  function saveUsedAccount(email, displayName, kind) {
    try {
      const norm = String(email || '').trim().toLowerCase();
      if (!norm) return;
      const rest = getUsedAccounts().filter(function (a) {
        return String(a.email || '').toLowerCase() !== norm;
      });
      rest.unshift({ email: norm, displayName: String(displayName || '').trim(), kind: kind || 'personal', ts: Date.now() });
      localStorage.setItem(USED_ACCOUNTS_KEY, JSON.stringify(rest.slice(0, MAX_USED_ACCOUNTS)));
    } catch (_) { /* ignore */ }
  }
  function escapeHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function initialsOf(name) {
    const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0].charAt(0) + parts[parts.length - 1].charAt(0)).toUpperCase();
  }
  function accountKindLabel(kind) {
    const t = window.nivT;
    if (kind === 'qgc') return t('account_kind_qgc');
    if (kind === 'trabajo') return t('account_kind_work');
    return t('account_kind_personal');
  }
  // The registry language selector, injected by every view render in
  // the slot the old "Change language" pill used to occupy. The classic
  // script paints it (label, options from DICT + LANG_LABELS) and owns
  // its clicks; this function only provides the markup.
  function langSelectorHTML() {
    return '<div class="niv-lang">'
      + '<button type="button" id="lang-toggle" class="niv-lang-current" aria-expanded="false" aria-haspopup="listbox" aria-controls="niv-lang-list"><span class="niv-lang-current-label"></span><span class="niv-lang-chev" aria-hidden="true">\u25be</span></button>'
      + '<div class="niv-lang-list" id="niv-lang-list" role="listbox" hidden></div>'
      + '</div>';
  }
  function accountsSectionHTML() {
    const addBtn = '<button type="button" class="account-add" data-add-account">'
      + '<span class="account-add-icon" aria-hidden="true">+</span>'
      + '<span data-i18n="add_another_account"></span></button>';
    if (QGI) {
      // QGC mode: approved-company pills under "Entrar con...". COMPANIES is
      // the approval list: only entries here are rendered. Empty = hide.
      const ids = Object.keys(COMPANIES);
      if (!ids.length) return '';
      const pills = ids.map(function (id) {
        const c = COMPANIES[id];
        return '<button type="button" class="account-pill" data-company-pill="' + escapeHtml(id) + '">'
          + '<span class="account-avatar account-avatar-logo"><img src="' + escapeHtml(c.logo) + '" alt="' + escapeHtml(c.name) + '" /></span>'
          + '<span class="account-meta">'
          + '<span class="account-name">' + escapeHtml(c.name) + '</span>'
          + '</span></button>';
      }).join('');
      return '<div class="accounts-section" id="accounts-section">'
        + '<div class="accounts-head"><div class="accounts-title" data-i18n="signin_with"></div>'
        + langSelectorHTML() + '</div>'
        + '<div id="accounts-list">' + pills + addBtn + '</div></div>';
    }
    const accounts = getUsedAccounts();
    const pills = accounts.map(function (a, i) {
      const label = a.displayName || a.email;
      return '<button type="button" class="account-pill" data-acct-index="' + i + '">'
        + '<span class="account-avatar">' + escapeHtml(initialsOf(label)) + '</span>'
        + '<span class="account-meta">'
        + '<span class="account-name">' + escapeHtml(label) + '</span>'
        + '<span class="account-kind">' + escapeHtml(accountKindLabel(a.kind)) + '</span>'
        + '</span></button>';
    }).join('');
    // External mode (non-PR): no "Add personal account" button — that's a
    // PR-only escape hatch. Non-PR users are already in the personal flow.
    return '<div class="accounts-section" id="accounts-section">'
      + '<div class="accounts-head"><div class="accounts-title" data-i18n="used_accounts"></div>'
      + langSelectorHTML() + '</div>'
      + '<div id="accounts-list">' + pills + '</div></div>';
  }
  function onAccountPillClick(e) {
    const coPill = e.target && e.target.closest ? e.target.closest('[data-company-pill]') : null;
    if (coPill) {
      // Approved-company pill: open that company's branded signin screen.
      const id = coPill.getAttribute('data-company-pill');
      if (id && COMPANIES[id]) showCompanyUI(id);
      return;
    }
    const addBtn = e.target && e.target.closest ? e.target.closest('[data-add-account]') : null;
    if (addBtn) {
      showAddAccountUI();
      return;
    }
    const pill = e.target && e.target.closest ? e.target.closest('.account-pill') : null;
    if (!pill) return;
    const accounts = getUsedAccounts();
    const acct = accounts[parseInt(pill.getAttribute('data-acct-index'), 10)];
    if (!acct || !acct.email) return;
    // A QGC account forces QGC mode (upgrade only, never downgrade):
    // QGC mode opens directly on the domain selector.
    if (acct.kind === 'qgc' && !QGI) { enterQgiDomainSelector(); return; }
    // Password-only re-auth: the account is fixed, only the password is asked.
    reauthShown = acct;
    navigateTo('reauth');
  }

  let QGI = false;        // currently rendered flow
  let qgcEscape = false;  // true when personal mode was entered from the QGC screen
  let country = null;     // resolved async; null until geo settles
  let pendingShown = false;
  let authInitDone = false;
  let authBusy = false;   // a login/signup submit is in flight
  let savePromptShown = false;  // the "save login?" prompt replaced the card
  let pendingAuthAction = null; // sign-in work gated behind the save-login prompt
  let persistenceChoiceBusy = false; // a save-login choice is being applied
  let prNoticeOn = false, geoNoticeOn = false, profileNoticeOn = false;

  const VALUE_IDS = ['login-email', 'login-pass'];
  function collectValues() {
    const v = {};
    for (const id of VALUE_IDS) {
      const el = document.getElementById(id);
      if (el) v[id] = el.value;
    }
    return v;
  }

  function formHTML(qgi) {
    const logoSrc = qgi ? './qgc-logo.jpg' : './assets/breakout-gradient.svg';
    const logoAlt = qgi ? 'Quality Glass' : 'Nivelato';
    return `
    <div class="split">
      <div class="brand-panel">
        ${qgi
          ? `<h1 class="logo">Nivelato<span class="adot">.</span></h1>
        <div class="tagline" data-i18n="tagline_qgc_brand"></div>`
          : `<h1 class="logo">Nivelato<span class="adot">.</span></h1>
        <div class="tagline" data-i18n="tagline"></div>`}
        ${qgi ? `<div class="tenant-block"><div class="tenant-logo"><img src="./qgc-logo.jpg" alt="Quality Glazing Contractors" /></div><div class="tenant-meta"><div class="tenant-name">Quality Glazing Contractors</div><div class="tenant-tag">[ Tenant \u00b7 Puerto Rico ]</div></div></div>` : `<div class="brand-logo-box"><img src="${logoSrc}" alt="${logoAlt}" /></div>`}
      </div>
      <div class="main-panel" data-envmark-card>
        ${accountsSectionHTML() || '<div class="accounts-head">' + langSelectorHTML() + '</div>'}
        ${qgi ? '' : `<div id="form-login">
          <form id="login-form" class="pl-form" autocomplete="on" onsubmit="return false">
      <p class="pl-p"><span data-i18n="prose_a"></span><label for="login-email" class="pl-sr" data-i18n="label_email"></label><input type="email" id="login-email" name="email" data-i18n-ph="ph_email" autocomplete="email" /><span data-i18n="prose_b"></span><label for="login-pass" class="pl-sr" data-i18n="label_password"></label><input type="password" id="login-pass" name="password" data-i18n-ph="ph_password" autocomplete="current-password" /><span>.</span></p>
      <div class="pl-actions"><button class="btn-primary" id="btn-login" type="submit" data-i18n="btn_login"></button><a href="#" id="forgot-link" class="forgot-link" data-i18n="forgot"></a></div>
    </form>
          <div class="error-msg" id="login-error" role="alert"></div>
        </div>`}
      </div>
    </div>`;
  }

  function renderForm(mode, keepState = false) {
    const prev = keepState ? collectValues() : {};
    QGI = (mode === 'qgi');
    document.body.classList.toggle('qgc-theme', QGI);
    const _tc = document.querySelector('meta[name="theme-color"]');
    if (_tc) _tc.setAttribute('content', '#0b0b0e');
    document.getElementById('app-card').innerHTML = formHTML(QGI);
    for (const id of Object.keys(prev)) {
      const el = document.getElementById(id);
      if (el) el.value = prev[id];
    }
    const lf = document.getElementById('login-form');
    if (lf) lf.addEventListener('submit', doLogin);
    const acctList = document.getElementById('accounts-list');
    if (acctList) acctList.addEventListener('click', onAccountPillClick);
    const forgot = document.getElementById('forgot-link');
    if (forgot) forgot.addEventListener('click', (e) => { e.preventDefault(); doForgotPassword(); });
    window.nivApplyLang();
  }

  // Notices live inside the card's scroll zone, never at the card's
  // top edge where the back chevron and view chrome sit.
  function noticeHost(card) {
    return card.querySelector('.card-scrollzone, .main-panel') || card;
  }

  function showGeoNotice() {
    geoNoticeOn = true;
    const card = document.getElementById('app-card');
    if (!card || document.getElementById('geo-note')) return;
    const note = document.createElement('div');
    note.id = 'geo-note';
    note.className = 'geo-note';
    note.textContent = window.nivT('geo_note');
    noticeHost(card).prepend(note);
  }

  // PR company-use notice. Puerto Rico companies can use Nivelato with up to
  // 5 users for now (apply at /pr/).
  function showPrNotice() {
    prNoticeOn = true;
    const card = document.getElementById('app-card');
    if (!card || document.getElementById('pr-note')) return;
    const t = window.nivT;
    const note = document.createElement('div');
    note.id = 'pr-note';
    note.setAttribute('role', 'alert');
    note.className = 'geo-note';
    // One-warning rule (Oct 17, 2026): in QGC mode this notice IS the
    // PR warning — geo lock, personal-account alternative and the
    // exclusivity + free-app line merged into a single element, so it
    // never stacks with a second QGC notice in the brand panel.
    note.innerHTML = (typeof QGI !== 'undefined' && QGI)
      ? t('pr_notice_merged_1')
      : t('pr_note_1');
    noticeHost(card).prepend(note);
  }

  // settings.html redirects here with ?missingProfile=1 when the signed-in
  // account has no users/{uid} doc — surface it instead of failing silently.
  function showMissingProfileNotice() {
    profileNoticeOn = true;
    const card = document.getElementById('app-card');
    if (!card || document.getElementById('profile-note')) return;
    const note = document.createElement('div');
    note.id = 'profile-note';
    note.className = 'geo-note';
    note.setAttribute('role', 'alert');
    note.textContent = window.nivT('profile_note');
    noticeHost(card).prepend(note);
  }

  // Enrollment invitation notice. Shown when this page load carried an
  // enrollment code (/company/enroll?code=, stashed by the init block at
  // the bottom of this script). Generic by design (spec
  // enrollment-qr-spec.md): it names Nivelato only — never the company
  // or the role — so a photographed QR leaks nothing about the shop.
  let enrollNoticeOn = false;
  function showEnrollNotice() {
    enrollNoticeOn = true;
    const card = document.getElementById('app-card');
    if (!card || document.getElementById('enroll-note')) return;
    const note = document.createElement('div');
    note.id = 'enroll-note';
    note.className = 'geo-note';
    note.setAttribute('role', 'alert');
    note.textContent = window.nivT('enroll_note');
    noticeHost(card).prepend(note);
  }

  // Re-render the visible notices in the new language (renderForm wipes them).
  function refreshNotices() {
    for (const id of ['pr-note', 'geo-note', 'profile-note', 'enroll-note']) {
      const el = document.getElementById(id);
      if (el) el.remove();
    }
    if (prNoticeOn) showPrNotice();
    if (geoNoticeOn) showGeoNotice();
    if (profileNoticeOn) showMissingProfileNotice();
    if (enrollNoticeOn) showEnrollNotice();
  }

  // Called by the classic script's setLang after applyLang: re-render every
  // dynamic surface (form, notices, save-login prompt, pending screen).
  window.__nivelatoOnLangChange = function () {
    // Every branch rebuilds #app-card (wiping the notice elements), so
    // re-render the notices in the new language on ALL paths, not just the
    // main form fallthrough.
    if (companyInfoShown) { renderCompanyInfoUI(); refreshNotices(); return; }
    if (savePromptShown) { showSaveLoginPrompt(); refreshNotices(); return; }
    if (travelShown) { renderTravelUI(); refreshNotices(); return; }
    if (addAccountShown) { renderAddAccountUI(); refreshNotices(); return; }
    if (cantAddShown) { renderCantAddUI(); refreshNotices(); return; }
    if (companyShown) { renderCompanyUI(); refreshNotices(); return; }
    if (companySelectShown) { renderCompanySelectUI(); refreshNotices(); return; }
    if (reauthShown) { renderReauthUI(); refreshNotices(); return; }
    renderForm(QGI ? 'qgi' : 'external', true);
    refreshNotices();
  };

  // ---- Language preference persistence (users/{uid}.language) ----
  // The login page keeps its own i18n in localStorage; when the user is
  // signed in, the choice is also written to the DB so it follows them
  // across devices, and the DB value wins on later sign-ins.
  window.__nivelatoSaveLangDb = async function (l) {
    try {
      if (!auth.currentUser) return false;
      if (l !== 'es' && l !== 'en') return false;
      await setDoc(doc(db, 'users', auth.currentUser.uid), { language: l }, { merge: true });
      try { localStorage.setItem('nl_lang_db', '1'); } catch (_) { /* ignore */ }
      return true;
    } catch (_) { return false; }
  };

  // ---- Dev options (hidden panel, Giulia only) ----
  // if you're reading this and you're not giulia: hi. this isn't for you. :)
  // Ctrl+Alt+D: open (Google gate on first unlock per browser); if the panel
  //   is open, revert all dev settings and close.
  // Ctrl+Alt+Shift+H: hide the panel (settings kept).
  // Settings persist in localStorage (nl_dev_*). Regional flags override the
  // detected country for geo-gated UI testing.
  var DEV_GEO_KEY = 'nl_dev_geo';
  var DEV_UNLOCK_KEY = 'nl_dev_unlocked';
  function devGet(k) { try { return localStorage.getItem(k); } catch (_) { return null; } }
  function devSet(k, v) { try { localStorage.setItem(k, v); } catch (_) { /* ignore */ } }
  function devDel(k) { try { localStorage.removeItem(k); } catch (_) { /* ignore */ } }

  function devEnsureDom() {
    if (document.getElementById('dev-overlay')) return;
    var badge = document.createElement('button');
    badge.id = 'dev-badge';
    badge.type = 'button';
    badge.textContent = '!! DEV !!';
    badge.addEventListener('click', devToggle);
    document.body.appendChild(badge);
    var ov = document.createElement('div');
    ov.id = 'dev-overlay';
    // p15: every dev-panel string goes through the dictionary (window.nivT),
    // and the overlay records the language it was built in so devOpen can
    // rebuild it after a language toggle.
    var dt = window.nivT;
    ov.setAttribute('data-dev-lang', (window.nivGetLang && window.nivGetLang()) || 'es');
    ov.innerHTML =
      '<div class="dev-modal" role="dialog" aria-label="' + dt('dev_title') + '">'
      + '<h2>' + dt('dev_title') + '</h2>'
      + '<div class="dev-hint">' + dt('dev_hint_html') + '</div>'
      + '<div id="dev-gate">'
      + '<div class="dev-card">'
      + '<div class="dev-card-title">' + dt('dev_gate_title') + '</div>'
      + '<div class="dev-card-sub">' + dt('dev_gate_sub') + '</div>'
      + '<button class="dev-btn" id="dev-google-btn" type="button">' + dt('signin_google') + '</button>'
      + '<button class="dev-btn primary" id="dev-signin-btn" type="button">' + dt('btn_login') + '</button>'
      + '<div class="dev-err" id="dev-gate-err"></div>'
      + '</div>'
      + '</div>'
      + '<div id="dev-sections" style="display:none">'
      + '<button class="dev-sec-btn" id="devsec-regional-btn" type="button">' + dt('dev_regional') + '</button>'
      + '<div class="dev-sec-body" id="devsec-regional" style="display:none">'
      + '<div class="dev-desc">' + dt('dev_regional_desc') + '</div>'
      + '<div id="dev-geo-opts"></div>'
      + '<div class="dev-geo-custom"><input id="dev-geo-custom" maxlength="2" placeholder="' + dt('dev_custom_country') + '" aria-label="' + dt('dev_custom_country') + '" /><button class="dev-btn" id="dev-geo-apply" type="button" style="width:auto;margin:0;padding:11px 18px;">' + dt('dev_set') + '</button></div>'
      + '</div>'
      + '<button class="dev-sec-btn" id="devsec-database-btn" type="button">' + dt('dev_database') + '</button>'
      + '<div class="dev-sec-body" id="devsec-database" style="display:none">'
      + '<div class="dev-desc">' + dt('dev_database_desc') + '</div>'
      + '<div id="dev-db-user"><div class="dev-desc">' + dt('dev_loading') + '</div></div>'
      + '<div class="dev-geo-custom"><input id="dev-db-path" placeholder="' + dt('dev_db_path_ph') + '" aria-label="' + dt('dev_db_path_aria') + '" /><button class="dev-btn" id="dev-db-browse" type="button" style="width:auto;margin:0;padding:11px 18px;">' + dt('dev_browse') + '</button></div>'
      + '<div id="dev-db-results"></div>'
      + '</div>'
      + '<button class="dev-sec-btn" id="devsec-ui-btn" type="button">' + dt('dev_ui') + '</button>'
      + '<div class="dev-sec-body" id="devsec-ui" style="display:none">'
      + '<div class="dev-desc">' + dt('dev_ui_desc') + '</div>'
      + '<div id="dev-company-opts"></div>'
      + '</div>'
      + '<button class="dev-sec-btn" id="devsec-backend-btn" type="button">' + dt('dev_backend') + '</button>'
      + '<div class="dev-sec-body" id="devsec-backend" style="display:none">'
      + '<div class="dev-desc">' + dt('dev_backend_desc') + '</div>'
      + '<div id="dev-backend-info"><div class="dev-desc">' + dt('dev_loading') + '</div></div>'
      + '<button class="dev-btn" id="dev-ping-btn" type="button">' + dt('dev_ping_backend') + '</button>'
      + '<div id="dev-ping-result"></div>'
      + '<div id="dev-fn-list"></div>'
      + '</div>'
      + '</div>'
      + '</div>';
    ov.addEventListener('click', function (e) { if (e.target === ov) devHide(); });
    document.body.appendChild(ov);
    document.getElementById('dev-google-btn').addEventListener('click', devGoogleGate);
    document.getElementById('dev-signin-btn').addEventListener('click', devGoogleGate);
    document.getElementById('devsec-regional-btn').addEventListener('click', function () {
      devToggleSection('regional', devRenderGeoOpts);
    });
    document.getElementById('devsec-database-btn').addEventListener('click', function () {
      devToggleSection('database', devRenderDbUser);
    });
    document.getElementById('devsec-ui-btn').addEventListener('click', function () {
      devToggleSection('ui', devRenderCompanyOpts);
    });
    document.getElementById('devsec-backend-btn').addEventListener('click', function () {
      devToggleSection('backend', devRenderBackendInfo);
    });
    document.getElementById('dev-db-browse').addEventListener('click', devBrowseCollection);
    document.getElementById('dev-ping-btn').addEventListener('click', devPingBackend);
    devEnsureDomGeoApply();
    if (devGet(DEV_UNLOCK_KEY) === '1') devShowBadge(true);
    devEnsureHoldZone();
  }

  // Mobile: long-press (1.5s) the top-right corner of the page = Ctrl+Alt+D.
  // the secret handshake, but for thumbs.
  var _holdTimer = null;
  function devEnsureHoldZone() {
    if (document.getElementById('dev-hold-zone')) return;
    var z = document.createElement('div');
    z.id = 'dev-hold-zone';
    z.setAttribute('aria-hidden', 'true');
    var start = function () {
      if (_holdTimer) clearTimeout(_holdTimer);
      _holdTimer = setTimeout(function () {
        _holdTimer = null;
        try { if (navigator.vibrate) navigator.vibrate(50); } catch (_) { /* ignore */ }
        devToggle();
      }, 1500);
    };
    var cancel = function () { if (_holdTimer) { clearTimeout(_holdTimer); _holdTimer = null; } };
    z.addEventListener('pointerdown', start);
    z.addEventListener('pointerup', cancel);
    z.addEventListener('pointercancel', cancel);
    z.addEventListener('pointerleave', cancel);
    document.body.appendChild(z);
  }

  function devToggleSection(name, renderFn) {
    var body = document.getElementById('devsec-' + name);
    if (!body) return;
    var open = body.style.display === 'none';
    ['regional', 'database', 'ui', 'backend'].forEach(function (n) {
      var b = document.getElementById('devsec-' + n);
      if (b) b.style.display = 'none';
    });
    if (open) {
      body.style.display = 'block';
      if (renderFn) renderFn();
    }
  }

  function devEnsureDomGeoApply() {
    document.getElementById('dev-geo-apply').addEventListener('click', function () {
      var v = (document.getElementById('dev-geo-custom').value || '').trim().toUpperCase();
      if (!/^[A-Z]{2}$/.test(v)) return;
      devSet(DEV_GEO_KEY, v);
      location.reload();
    });
  }

  function devShowBadge(show) {
    var b = document.getElementById('dev-badge');
    if (b) b.style.display = show ? 'block' : 'none';
  }
  function devShowSections() {
    document.getElementById('dev-gate').style.display = 'none';
    document.getElementById('dev-sections').style.display = 'block';
  }
  function devOpen() {
    // Rebuild a stale-language overlay (language was toggled after it was
    // first built) so the panel opens in the active language.
    var existing = document.getElementById('dev-overlay');
    var curLang = (window.nivGetLang && window.nivGetLang()) || 'es';
    if (existing && existing.getAttribute('data-dev-lang') !== curLang) {
      existing.remove();
      var b = document.getElementById('dev-badge');
      if (b) b.remove();
    }
    devEnsureDom();
    document.getElementById('dev-overlay').classList.add('open');
    if (devGet(DEV_UNLOCK_KEY) === '1') devShowSections();
  }
  function devHide() {
    var ov = document.getElementById('dev-overlay');
    if (ov) ov.classList.remove('open');
  }
  function devIsOpen() {
    var ov = document.getElementById('dev-overlay');
    return !!(ov && ov.classList.contains('open'));
  }
  function devRevertClose() {
    // Revert all dev settings (keep the unlock itself).
    try {
      var rm = [];
      for (var i = 0; i < localStorage.length; i++) {
        var k = localStorage.key(i);
        if (k && k.indexOf('nl_dev_') === 0 && k !== DEV_UNLOCK_KEY) rm.push(k);
      }
      rm.forEach(function (k) { try { localStorage.removeItem(k); } catch (_) {} });
    } catch (_) { /* ignore */ }
    devHide();
    devShowBadge(devGet(DEV_UNLOCK_KEY) === '1');
  }
  function devToggle() {
    devEnsureDom();
    if (devIsOpen()) { devHide(); return; } // M34: chord-close is a plain close; reverting nl_dev_* is no longer a side effect of the toggle
    devOpen();
  }

  // Google gate: secondary app instance so the login page's own auth session
  // is never disturbed. The email must be in the devAllowlist collection
  // (kept in sync with the Play Console closed-testing list).
  var _devApp = null, _devAuth = null;
  async function devGoogleGate() {
    var errEl = document.getElementById('dev-gate-err');
    errEl.textContent = '';
    try {
      if (!_devApp) {
        try { _devApp = initializeApp(defaultFirebaseConfig, 'nivelato-dev-gate'); }
        catch (_) { _devApp = getApp('nivelato-dev-gate'); }
        _devAuth = getAuth(_devApp);
      }
      var cred = await signInWithPopup(_devAuth, new GoogleAuthProvider());
      var email = (cred.user && cred.user.email ? cred.user.email : '').toLowerCase();
      if (!email) throw new Error('no-email');
      var devDb = getFirestore(_devApp);
      var snap = await getDoc(doc(devDb, 'devAllowlist', email));
      if (!snap.exists()) {
        await signOut(_devAuth).catch(function () {});
        errEl.textContent = window.nivT('dev_not_enrolled');
        return;
      }
      // Keep the dev-gate Google session: the Backend ping reuses it, and the
      // login page's own auth session is untouched (separate app instance).
      devSet(DEV_UNLOCK_KEY, '1');
      devShowBadge(true);
      devShowSections();
    } catch (e) {
      var code = (e && e.code) || '';
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') return;
      // Surface the real code: the popup failing blank gives us nothing to go on otherwise.
      errEl.textContent = window.nivT('dev_signin_failed') + (code ? ' (' + code + ')' : '') + window.nivT('dev_try_again_suffix');
    }
  }

  function devRenderGeoOpts() {
    var cur = devGet(DEV_GEO_KEY) || '';
    var opts = [
      { v: '', label: window.nivT('dev_geo_auto') },
      { v: 'PR', label: 'Puerto Rico' },
      { v: 'US', label: window.nivT('dev_geo_us') },
    ];
    var box = document.getElementById('dev-geo-opts');
    box.innerHTML = '';
    opts.forEach(function (o) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'dev-geo-opt' + (cur === o.v ? ' active' : '');
      b.textContent = o.label + (cur === o.v ? ' ✓' : '');
      b.addEventListener('click', function () {
        if (o.v) devSet(DEV_GEO_KEY, o.v); else devDel(DEV_GEO_KEY);
        location.reload();
      });
      box.appendChild(b);
    });
    if (cur && opts.every(function (o) { return o.v !== cur; })) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'dev-geo-opt active';
      b.textContent = cur + ' ✓';
      b.addEventListener('click', function () { devDel(DEV_GEO_KEY); location.reload(); });
      box.appendChild(b);
    }
  }

  function devEsc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  // ---- Database section: the signed-in account's scope + a collection browser.
  // Reads go through security rules, so this is exactly the app's view of the DB.
  async function devRenderDbUser() {
    var el = document.getElementById('dev-db-user');
    var u = auth.currentUser;
    if (!u) {
      el.innerHTML = '<div class="dev-kv">' + window.nivT('dev_not_signed_in_html') + '</div>';
      return;
    }
    el.innerHTML = '<div class="dev-desc">' + window.nivT('dev_loading') + '</div>';
    var claims = {};
    try { claims = (await u.getIdTokenResult()).claims || {}; } catch (_) { /* ignore */ }
    var userDoc = null, userDocErr = null;
    try {
      var s = await getDoc(doc(db, 'users', u.uid));
      userDoc = s.exists() ? s.data() : null;
      if (!s.exists()) userDocErr = window.nivT('dev_no_user_doc');
    } catch (e) { userDocErr = (e && e.code) || window.nivT('dev_read_failed'); }
    var claimRows = Object.keys(claims).filter(function (k) {
      return ['role', 'orgId', 'company', 'flow', 'geoOk', 'licenseStatus', 'email', 'email_verified'].indexOf(k) >= 0;
    }).map(function (k) { return '<b>' + devEsc(k) + '</b>: ' + devEsc(JSON.stringify(claims[k])); }).join('<br>');
    el.innerHTML = '<div class="dev-kv">'
      + '<b>uid</b>: ' + devEsc(u.uid) + '<br>'
      + '<b>email</b>: ' + devEsc(u.email || '(none)') + '<br>'
      + (claimRows ? claimRows + '<br>' : '')
      + '<b>users/{uid}</b>: ' + (userDocErr ? devEsc(userDocErr) : window.nivT('dev_loaded_below')) + '</div>'
      + (userDoc ? '<div class="dev-pre">' + devEsc(JSON.stringify(userDoc, null, 2)) + '</div>' : '');
  }

  async function devBrowseCollection() {
    var path = (document.getElementById('dev-db-path').value || '').trim().replace(/^\/+|\/+$/g, '');
    var resEl = document.getElementById('dev-db-results');
    if (!path) return;
    resEl.innerHTML = '<div class="dev-desc">' + window.nivT('dev_loading') + '</div>';
    try {
      var snap = await getDocs(query(collection(db, path), limit(25)));
      if (snap.empty) { resEl.innerHTML = '<div class="dev-desc">' + window.nivT('dev_no_docs') + '</div>'; return; }
      resEl.innerHTML = '';
      var head = document.createElement('div');
      head.className = 'dev-desc';
      head.textContent = snap.size + window.nivT('dev_docs_suffix');
      resEl.appendChild(head);
      snap.forEach(function (d) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'dev-doc-item';
        b.textContent = d.id;
        b.addEventListener('click', async function () {
          var old = b.nextSibling;
          if (old && old.className === 'dev-pre') { old.remove(); return; }
          try {
            var ds = await getDoc(doc(db, path, d.id));
            var pre = document.createElement('div');
            pre.className = 'dev-pre';
            pre.textContent = JSON.stringify(ds.exists() ? ds.data() : null, null, 2);
            b.after(pre);
          } catch (e) {
            var pre2 = document.createElement('div');
            pre2.className = 'dev-err';
            pre2.textContent = window.nivT('dev_read_failed_prefix') + ((e && e.code) || 'error');
            b.after(pre2);
          }
        });
        resEl.appendChild(b);
      });
    } catch (e) {
      resEl.innerHTML = '<div class="dev-err">' + window.nivT('dev_browse_failed_prefix') + devEsc((e && e.code) || 'error')
        + window.nivT('dev_browse_failed_suffix') + '</div>';
    }
  }

  // ---- UI section: preview the page as a specific company.
  var DEV_COMPANY_KEY = 'nl_dev_company';
  function devRenderCompanyOpts() {
    var cur = devGet(DEV_COMPANY_KEY) || '';
    var box = document.getElementById('dev-company-opts');
    box.innerHTML = '';
    var ids = [''].concat(Object.keys(typeof COMPANIES !== 'undefined' ? COMPANIES : {}));
    ids.forEach(function (id) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'dev-geo-opt' + (cur === id ? ' active' : '');
      b.textContent = (id ? id : window.nivT('dev_company_auto')) + (cur === id ? ' ✓' : '');
      b.addEventListener('click', function () {
        if (id) devSet(DEV_COMPANY_KEY, id); else devDel(DEV_COMPANY_KEY);
        location.reload();
      });
      box.appendChild(b);
    });
    var note = document.createElement('div');
    note.className = 'dev-desc';
    note.textContent = window.nivT('dev_company_note');
    box.appendChild(note);
  }

  // ---- Backend section: project info + function inventory from the server.
  function devRenderBackendInfo() {
    var el = document.getElementById('dev-backend-info');
    var cfg = defaultFirebaseConfig || {};
    el.innerHTML = '<div class="dev-kv">'
      + '<b>' + window.nivT('dev_label_project') + '</b>: ' + devEsc(cfg.projectId || '?') + '<br>'
      + '<b>' + window.nivT('dev_label_functions_region') + '</b>: us-central1<br>'
      + '<b>' + window.nivT('dev_label_auth_domain') + '</b>: ' + devEsc(cfg.authDomain || '?') + '</div>';
    document.getElementById('dev-fn-list').innerHTML = '';
    document.getElementById('dev-ping-result').innerHTML = '';
  }

  function devRenderFnList(fns) {
    var el = document.getElementById('dev-fn-list');
    el.innerHTML = '';
    (fns || []).forEach(function (f) {
      var row = document.createElement('div');
      row.className = 'dev-fn-row';
      row.innerHTML = '<span class="dev-fn-name">' + devEsc(f.name) + '</span>'
        + '<span class="dev-fn-type">' + devEsc(f.type) + ' · ' + devEsc(f.region) + '</span>';
      el.appendChild(row);
    });
  }

  async function devPingBackend() {
    var resEl = document.getElementById('dev-ping-result');
    resEl.innerHTML = '<div class="dev-desc">' + window.nivT('dev_pinging') + '</div>';
    try {
      if (!_devApp) {
        try { _devApp = initializeApp(defaultFirebaseConfig, 'nivelato-dev-gate'); }
        catch (_) { _devApp = getApp('nivelato-dev-gate'); }
        _devAuth = getAuth(_devApp);
      }
      if (!_devAuth.currentUser) {
        await devGoogleGate();
        if (!_devAuth.currentUser) throw new Error(window.nivT('dev_google_needed'));
      }
      var t0 = Date.now();
      var res = await httpsCallable(getFunctions(_devApp, 'us-central1'), 'devPing')();
      var ms = Date.now() - t0;
      var d = res.data || {};
      resEl.innerHTML = '<div class="dev-kv"><b>ok</b> · ' + ms + window.nivT('dev_ms_roundtrip') + '<br><b>' + window.nivT('dev_label_server_time') + '</b>: '
        + devEsc(d.now || '?') + '<br><b>' + window.nivT('dev_label_project') + '</b>: ' + devEsc(d.project || '?') + '</div>';
      if (d.functions) devRenderFnList(d.functions);
    } catch (e) {
      var code = (e && e.code) || '';
      if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        resEl.innerHTML = '<div class="dev-desc">' + window.nivT('dev_signin_cancelled') + '</div>';
        return;
      }
      resEl.innerHTML = '<div class="dev-err">' + window.nivT('dev_ping_failed_prefix') + devEsc((e && e.message) || code || 'error') + '</div>';
    }
  }

  window.addEventListener('keydown', function (e) {
    if (!(e.ctrlKey && e.altKey && !e.metaKey)) return;
    var k = (e.key || '').toLowerCase();
    if (k === 'd' && !e.shiftKey) { e.preventDefault(); devToggle(); }
    else if (k === 'h' && e.shiftKey) { e.preventDefault(); devHide(); }
  });
  // Badge reflects an existing unlock on load (DOM may not be ready yet).
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', devEnsureDom);
  } else { devEnsureDom(); }

  // ---- Cross-origin SSO handoff ----
  // the login page lives here, the app lives over there,
  // and this is the diplomatic pouch between them. do not shake.
  // This page lives on login.nivelatolabs.com; the app lives on
  // app.nivelatolabs.com (and dashboard.nivelatolabs.com). Firebase Auth
  // sessions are origin-scoped, so after a successful sign-in here we mint
  // a short-lived custom token for the same uid and hand it to the app's
  // sso.html, which signs in there and lands on `next`.
  const APP_ORIGIN = 'https://app.nivelatolabs.com';
  const SSO_ORIGINS = [APP_ORIGIN, 'https://dashboard.nivelatolabs.com'];
  function sanitizeNext(n) {
    if (typeof n !== 'string' || !(n = n.trim())) return null;
    if (n.charAt(0) === '/') {
      if (n.charAt(1) === '/' || /[\s\\]/.test(n)) return null;
      return n;
    }
    try {
      const u = new URL(n);
      if (u.protocol !== 'https:') return null;
      if (SSO_ORIGINS.indexOf(u.origin) === -1) return null;
      return u.toString();
    } catch (_) { return null; }
  }
  // Returns true when the handoff navigation started, false when minting
  // the token failed (caller shows the form error; the user stays put).
  // lastSsoError carries the failure reason for the visible diagnostic.
  let lastSsoError = null;
  async function ssoHandoff(defaultNext) {
    const next = sanitizeNext(new URLSearchParams(window.location.search).get('next')) || defaultNext;
    if (window.location.origin === APP_ORIGIN && next.charAt(0) === '/') {
      window.location.href = next;
      return true;
    }
    try {
      // centralFunctions is bound to a separate Firebase app instance
      // ('nivelato-central'), so httpsCallable can never see the signed-in
      // user on the default app and never attaches the Authorization header
      // (→ 401 "Sign in first."). Call the callable endpoint directly with
      // an explicit ID token instead.
      const idToken = auth.currentUser ? await auth.currentUser.getIdToken(true) : null;
      if (!idToken) throw new Error('no-id-token');
      const resp = await fetch('https://us-central1-nivelato-app.cloudfunctions.net/mintSsoToken', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + idToken },
        body: JSON.stringify({ data: {} })
      });
      const text = await resp.text();
      let body = null;
      try { body = JSON.parse(text); } catch (_) { /* non-JSON body */ }
      const token = body && body.result && body.result.customToken;
      if (!token) throw new Error('no-custom-token s' + resp.status + ' ' + text.slice(0, 160));
      // SSO must complete on the destination's origin (Firebase Auth is per-origin).
      // Dashboard dests use dashboard.nivelatolabs.com/sso.html; app dests use the app origin.
      const destOrigin = next.indexOf('https://dashboard.nivelatolabs.com') === 0
        ? 'https://dashboard.nivelatolabs.com' : APP_ORIGIN;
      const destNext = next;
      try { sessionStorage.setItem('nivelato_last_handoff', String(Date.now())); } catch (_) {}
      window.location.replace(destOrigin + '/sso.html#ctoken=' + encodeURIComponent(token)
        + '&next=' + encodeURIComponent(destNext));
      return true;
    } catch (e) {
      console.error('[Nivelato] SSO handoff failed:', (e && e.code) || e);
      lastSsoError = (e && (e.code || e.message)) || String(e);
      return false;
    }
  }
  function ssoFailed(errEl) {
    if (!errEl) {
      // The main form's error element may not exist in company/travel views.
      // Fall back to any visible error container.
      errEl = document.querySelector('.error-msg');
    }
    if (!errEl) return;
    errEl.textContent = window.nivT('sso_failed');
    errEl.classList.add('visible');
  }

  async function postAuthRedirect() {
    // Loop breaker: if we just did an SSO handoff within the last 60s, don't
    // mint another token — something downstream is bouncing us back.
    try {
      const lastHandoff = parseInt(sessionStorage.getItem('nivelato_last_handoff') || '0', 10);
      if (Date.now() - lastHandoff < 60000) {
        console.warn('[Nivelato] SSO handoff loop detected, holding.');
        const errEl = document.getElementById('login-error');
        if (errEl) { errEl.textContent = 'Se detectó un bucle de inicio de sesión. Espera un minuto e inténtalo de nuevo.'; errEl.classList.add('visible'); }
        return;
      }
    } catch (_) {}
    // flowGate → claims → verdict routing, then SSO handoff to the app.
    const gate = await ensureFlowClaims();
    if (gate.ok && !gate.cached && routeAfterGate(gate.verdict, gate.reason)) return;
    const userDoc = await getDoc(doc(db, 'users', auth.currentUser.uid));
    const userData = userDoc.data() || {};
    const role = userData.role;
    const tier = (userData.tier || 'free').toLowerCase();
    const isQgc = userData.orgId === 'NJBBG5';
    // Seed the company-theme fast-path flag for the app pages (QGC = gray theme).
    seedCompanyThemeFlag(userData);
    // Adopt the DB-saved language, unless the user explicitly toggled the
    // language this session (their choice wins over a stale DB read; write
    // it through now in case the toggle happened while signed out).
    const dbLang = userData.language;
    if (typeof sessionExplicitLang === 'string' && (sessionExplicitLang === 'es' || sessionExplicitLang === 'en')) {
      if (window.__nivelatoSaveLangDb) { try { window.__nivelatoSaveLangDb(sessionExplicitLang); } catch (_) {} }
    } else if ((dbLang === 'es' || dbLang === 'en') && window.__nivelatoAdoptDbLang) {
      try { window.__nivelatoAdoptDbLang(dbLang); } catch (_) { /* ignore */ }
    }
    // QGC orgs: role-based routing (existing behavior). Personal/external
    // accounts: the dashboard works for every tier, free included;
    // upgrading is voluntary via the dashboard's upgrade modal.
    const dest = isQgc
      ? ((role === 'owner' || role === 'cotizador') ? 'https://dashboard.nivelatolabs.com/' : 'https://app.nivelatolabs.com/')
      : 'https://dashboard.nivelatolabs.com/';
    // Shared session cookie (session-bridge.js): establish it from this
    // origin's fresh session BEFORE handing off, so later crossings
    // between the app and the dashboard restore silently from the cookie
    // instead of bouncing back to this form. Best-effort with a hard cap;
    // a cookie failure never blocks the handoff. This page's Oct 6 rule
    // is untouched: nothing here adopts or redirects on an existing
    // session — this runs only inside the post-sign-in redirect.
    try {
      const _bridge = await import('./session-bridge.js');
      await Promise.race([
        _bridge.establishSessionCookie(),
        new Promise((res) => setTimeout(res, 2500)),
      ]);
    } catch (_) { /* cookie is an enhancement, not a gate */ }
    if (await ssoHandoff(dest)) return;
    // Token mint failed (e.g. functions not deployed yet): stay on the form.
    ssoFailed(document.getElementById('login-error'));
    const btn = document.getElementById('btn-login');
    if (btn) { btn.disabled = false; btn.textContent = window.nivT('btn_login'); }
    authBusy = false;
  }

  async function doLogin(e) {
    e.preventDefault();
    if (authBusy) return;
    authBusy = true;
    const t = window.nivT;
    const btn = document.getElementById('btn-login');
    const errEl = document.getElementById('login-error');
    const email = document.getElementById('login-email').value.trim();
    const pass  = document.getElementById('login-pass').value;
    if (btn) { btn.disabled = true; btn.textContent = t('btn_login_busy'); }
    if (errEl) errEl.classList.remove('visible');
    // The persistence choice must be applied BEFORE the sign-in runs:
    // Firebase's documented contract is that setPersistence only governs
    // sessions created after it is set. The save-login prompt therefore
    // gates the sign-in itself (see promptPersistenceThen below).
    promptPersistenceThen(async () => {
      try {
        await signInWithEmailAndPassword(auth, email, pass);
        // QGC device trust: this device proved it is QGC. Remember it so
        // later visits skip geo-detection and go straight to QGC mode.
        if (QGI) markQgcAuthed();
        // Remember this account for the "Cuentas usadas" picker.
        try {
          const _dn = (auth.currentUser && auth.currentUser.displayName) || '';
          saveUsedAccount(email, _dn, QGI ? 'qgc' : 'personal');
        } catch (_) { /* ignore */ }
        await postAuthRedirect();
      } catch (err) {
        // The prompt replaced the form; rebuild it to show the error.
        renderForm(QGI ? 'qgi' : 'external', true);
        refreshNotices();
        const emailEl = document.getElementById('login-email');
        if (emailEl) emailEl.value = email;
        const errEl2 = document.getElementById('login-error');
        if (errEl2) { errEl2.textContent = friendlyError(err && err.code); errEl2.classList.add('visible'); }
        authBusy = false;
      }
    });
  }

  // "Save login on this device?" — local persistence keeps the session
  // across restarts; session persistence drops it when the tab closes.
  // The prompt is shown BEFORE the sign-in it belongs to and gates it:
  // the chosen persistence is set on the Auth instance first, and only
  // then does the pending sign-in action run, so the choice genuinely
  // governs the session that gets created (both sign-in paths, email
  // and Google, pass through this gate). Because the prompt precedes
  // the auth result BY DESIGN, its copy must stay neutral about the
  // outcome: it used to headline "Sesión iniciada" (save_title), so a
  // rejected sign-in flashed a full success screen before bouncing
  // back with the error. Never let this prompt claim success again;
  // success copy belongs to postAuthRedirect and later.
  function showSaveLoginPrompt() {
    savePromptShown = true;
    const t = window.nivT;
    const card = document.getElementById('app-card');
    card.innerHTML = langSelectorHTML()
      + '<h1 class="logo">Nivelato<span class="adot">.</span></h1>'
      + '<div class="tagline">' + t('save_title') + '</div>'
      + '<div class="card-scrollzone">'
      + '<p style="color:#a7a7b3;font-size:14px;line-height:1.6;margin:0 0 24px">' + t('save_q') + '</p>'
      + '<button class="btn-primary" id="btn-save-yes" type="button">' + t('save_yes') + '</button>'
      + '<button class="btn-primary" id="btn-save-no" type="button" style="background:transparent;border:1px solid #2c2c31;color:#f2f1ec;margin-top:10px">' + t('save_no') + '</button>'
      + '<div class="error-msg" id="login-error" role="alert"></div>'
      + '</div>';
    window.nivApplyLang();
    document.getElementById('btn-save-yes').addEventListener('click', () => finishPersistenceChoice(browserLocalPersistence));
    document.getElementById('btn-save-no').addEventListener('click', () => finishPersistenceChoice(browserSessionPersistence));
  }

  // Gate a sign-in action behind the save-login prompt. The action runs
  // once the user picks a persistence (or immediately re-runs the prompt
  // render on language change, via __nivelatoOnLangChange).
  function promptPersistenceThen(action) {
    pendingAuthAction = action;
    showSaveLoginPrompt();
  }

  async function finishPersistenceChoice(persistence) {
    if (persistenceChoiceBusy) return;
    persistenceChoiceBusy = true;
    const yesBtn = document.getElementById('btn-save-yes');
    const noBtn = document.getElementById('btn-save-no');
    if (yesBtn) yesBtn.disabled = true;
    if (noBtn) noBtn.disabled = true;
    try {
      await setPersistence(auth, persistence);
    } catch (_) { /* best effort; default persistence still applies */ }
    const action = pendingAuthAction;
    pendingAuthAction = null;
    savePromptShown = false;
    persistenceChoiceBusy = false;
    if (action) await action();
  }


  function friendlyError(code) {
    const t = window.nivT;
    const map = {
      'auth/invalid-email':          t('err_invalid_email'),
      'auth/user-not-found':         t('err_invalid_credential'),
      'auth/wrong-password':         t('err_invalid_credential'),
      'auth/invalid-credential':     t('err_invalid_credential'),
      'auth/missing-password':       t('err_missing_password'),
      'auth/missing-email':          t('err_missing_email'),
      'auth/email-already-in-use':   t('err_email_in_use'),
      'auth/weak-password':          t('err_weak_password'),
      'auth/too-many-requests':      t('err_too_many'),
      'missing-name':                t('err_missing_name'),
      'missing-orgname':             t('err_missing_orgname'),
      'missing-code':                t('err_missing_code'),
      'invalid-code':                t('err_invalid_code'),
    };
    return map[code] || t('err_invalid_credential');
  }

  // ---- Travel verification backend seam (TODO) ----
  // for when the laptop says "not PR" but the heart says "PR"
  // A QGC-trusted device outside PR can request a 30-day travel grant via
  // an email verification link. The frontend flow (detection, UI, grant
  // check, link redeem) is fully built below; the two functions here are
  // the backend seam, currently stubs.
  //
  // TODO(backend): implement requestTravelVerification.
  //   Firebase callable `requestTravelVerification`:
  //   - input: { email } — must belong to an existing user in the QGC org
  //   - generates a single-use token tied to the user's UID, expiring in 1 hour
  //   - sends the verification email via the existing email infra; the link is
  //     https://login.nivelatolabs.com/?travel_verify=<token>
  //   - resolves on success, rejects with { code } on failure
  async function sendTravelVerificationEmail(email) {
    const { data } = await httpsCallable(centralFunctions, 'requestTravelVerification')({ email });
    return data;
  }
  //
  // TODO(backend): implement redeemTravelVerification.
  //   Firebase callable `redeemTravelVerification`:
  //   - input: { token } — single-use, UID-tied, 1h expiry
  //   - validates and burns the token
  //   - resolves { validUntil } where validUntil = Date.now() + 30 days (epoch ms)
  //   - rejects with { code: 'invalid-travel-token' } on bad/expired/used token
  async function redeemTravelVerification(token) {
    const { data } = await httpsCallable(centralFunctions, 'redeemTravelVerification')({ token });
    return data;
  }

  // ---- Travel verification UI ----
  // Shown on QGC-trusted devices that are definitively outside PR without a
  // valid travel grant. QGC gray themed. Re-rendered on language change
  // like the other dynamic screens.
  let travelShown = false;    // travel verification screen is visible
  let travelSent = false;     // the verification link was sent
  let travelLinkError = false; // a ?travel_verify link was invalid/expired

  // ---- Company-branded signin ----
  // put on the company costume. the logo goes on, the personality stays.
  // APPROVAL LIST: only companies in this object appear in the PR domain
  // selector and the "Join a company" selector. Adding a company here =
  // Giulia's manual approval (after the meeting/contact process described
  // in the inquiry text). An empty object hides the selectors gracefully.
  // Per-company signin screens (mockup). name/logo are shown as-is (proper
  // nouns); signinText, inquiryText and signinButton are per-language;
  // employeeNotice names a dictionary key (employeeNoticeKey) so the notice
  // renders fully in the active language (M40: the old plain string mixed
  // an English prefix with a Spanish body in both modes).
  // location is optional and used for nearest-first proximity sorting.
  // domains is optional; used for manual company lookup by domain.
  const COMPANIES = {
    qgc: {
      name: 'Quality Glazing Contractors',
      logo: './qgc-logo.jpg',
      location: { lat: 18.4663, lng: -66.1057, label: 'San Juan, PR' },
      domains: ['qgipr.com'],
      domainPlaceholder: 'qgipr.com', // shown in the manual "sign into another company" domain input
      signinText: {
        es: 'Ingresa las credenciales de tu empresa para iniciar sesión.',
        en: 'Enter your company credentials to sign in.'
      },
      employeeNoticeKey: 'employee_notice_qgc',
      inquiryText: {
        es: 'Si eres una empresa y quieres usar Nivelato en PR, contáctanos por el correo en nivelatolabs.com > Contacto. Recibirás una respuesta dentro de 1 semana. Ten en cuenta que este acceso se otorga después de una reunión para asegurarnos de que obtengas las funciones adecuadas para tu empresa.',
        en: 'If you are a company wanting to use Nivelato in PR. Please contact using the email at nivelatolabs.com > Contact. You will get a response within 1 week. Please note that this access will be given after a meeting and contacting to make sure you get the right features for your company.'
      },
      signinButton: {
        es: 'Iniciar sesión en Quality Glazing Contractors',
        en: 'Sign into Quality Glazing Contractors'
      },
      signinWebhook: null, // optional: URL for webhook-driven custom signin UI (see contract below)
      travelNotice: true, // show the outside-PR travel notice on this company's signin screen
    }
  };
  function companyText(company, field) {
    const lang = (window.nivGetLang && window.nivGetLang()) || 'es';
    const v = company[field] || {};
    return v[lang] || v.es || '';
  }

  // ---- Company proximity (nearest-first selector) ----
  // User coords come from the same IP-geo provider the page already trusts
  // (ipapi.co/json); fetched lazily once, only when the selector opens.
  // No coords = approval-list (config) order.
  let userCoords = null;
  let userCoordsFetched = false;
  function ensureUserCoords() {
    if (userCoordsFetched || userCoords) return;
    userCoordsFetched = true;
    fetch('https://ipapi.co/json/')
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (j) {
        if (j && isFinite(+j.latitude) && isFinite(+j.longitude)) {
          userCoords = { lat: +j.latitude, lng: +j.longitude };
          if (companySelectShown) { renderCompanySelectUI(); refreshNotices(); } // re-sort nearest-first
        }
      })
      .catch(function () { /* keep config order */ });
  }
  function haversineKm(a, b) {
    const R = 6371;
    const dLat = (b.lat - a.lat) * Math.PI / 180;
    const dLng = (b.lng - a.lng) * Math.PI / 180;
    const s = Math.sin(dLat / 2) * Math.sin(dLat / 2)
      + Math.cos(a.lat * Math.PI / 180) * Math.cos(b.lat * Math.PI / 180)
      * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.sqrt(s));
  }
  function sortedCompanies() {
    const list = Object.keys(COMPANIES).map(function (id) {
      const c = {};
      for (const k in COMPANIES[id]) c[k] = COMPANIES[id][k];
      c.id = id;
      return c;
    });
    if (!userCoords) return list;
    list.sort(function (x, y) {
      const xl = x.location, yl = y.location;
      if (xl && yl) return haversineKm(userCoords, xl) - haversineKm(userCoords, yl);
      if (xl) return -1;
      if (yl) return 1;
      return 0;
    });
    return list;
  }

  // ---- Add-account + cant-add views (mockup) ----
  // Dedicated screens reached from the "Añadir otra cuenta" picker button.
  // In QGC mode, an added account must be QGC-verified (users/{uid}.isQGC);
  // otherwise the cant-add error screen is shown instead.
  let addAccountShown = false; // add-account screen is visible
  let cantAddShown = false;    // cant-add error screen is visible
  let companyShown = null;
  let companyInfoShown = null;     // company-branded signin screen is visible (company id)
  let companySelectShown = false; // "join a company" selector is visible
  let reauthShown = null;      // password-only re-auth screen is visible (account object)

  // ---- View navigation: slide animations + history ----
  // slides. history. the back button works. we checked.
  // Views: 'main' | 'add-account' | 'company-select' | 'cant-add' | 'reauth' | 'company:<id>'.
  // Forward navigation: slide in from the right + pushState. Back (chevron or
  // device back button): slide in from the left via the popstate handler.
  // Language-toggle and geo-settle re-renders call render*UI() directly, so
  // they never animate and never touch history.
  let currentView = 'main';
  const VIEW_ORDER = { 'main': 0, 'add-account': 1, 'company-select': 2, 'cant-add': 2, 'reauth': 1 };
  function viewOrder(v) {
    if (typeof v === 'string' && v.indexOf('company:') === 0) return 3;
    return VIEW_ORDER[v] !== undefined ? VIEW_ORDER[v] : 0;
  }
  function animateView(direction) {
    const card = document.getElementById('app-card');
    if (!card) return;
    const cls = direction === 'back' ? 'niv-anim-back' : 'niv-anim-fwd';
    card.classList.remove('niv-anim-fwd', 'niv-anim-back');
    void card.offsetWidth; // restart the animation when re-adding the class
    card.classList.add(cls);
    setTimeout(function () { card.classList.remove(cls); }, 320);
  }
  function renderView(view) {
    if (view === 'main') {
      addAccountShown = false; cantAddShown = false; companyShown = null; companyInfoShown = null; companySelectShown = false; reauthShown = null;
      if (QGI) qgcEscape = false;
      renderForm(QGI ? 'qgi' : 'external', true);
      refreshNotices();
    } else if (view === 'add-account') {
      addAccountShown = true; cantAddShown = false; companyShown = null; companyInfoShown = null; companySelectShown = false;
      renderAddAccountUI();
    } else if (view === 'company-select') {
      companySelectShown = true; addAccountShown = false; cantAddShown = false; companyShown = null; companyInfoShown = null; reauthShown = null;
      if (QGI) qgcEscape = false;
      renderCompanySelectUI();
    } else if (view === 'cant-add') {
      cantAddShown = true; addAccountShown = false; companyShown = null; companyInfoShown = null; companySelectShown = false; reauthShown = null;
      renderCantAddUI();
    } else if (view === 'reauth') {
      // Password-only re-auth: the account is fixed, only the password is asked.
      if (!reauthShown || !reauthShown.email) { backToMainView(); return; }
      addAccountShown = false; cantAddShown = false; companyShown = null; companyInfoShown = null; companySelectShown = false;
      renderReauthUI();
    } else if (typeof view === 'string' && view.indexOf('company-details:') === 0) {
      const id = view.slice('company-details:'.length);
      if (!COMPANIES[id]) return;
      companyShown = id; companyInfoShown = id; addAccountShown = false; cantAddShown = false; companySelectShown = false; reauthShown = null;
      renderCompanyInfoUI();
    } else if (typeof view === 'string' && view.indexOf('company:') === 0) {
      const id = view.slice('company:'.length);
      if (!COMPANIES[id]) return; // unknown company: ignore stale state
      companyShown = id; companyInfoShown = null; addAccountShown = false; cantAddShown = false; companySelectShown = false; reauthShown = null;
      renderCompanyUI();
    } else {
      return;
    }
    currentView = view;
    // m24: every render above rebuilt #app-card and wiped the notice
    // elements, so refresh them here for ALL navigation paths, not only
    // the setLang-triggered renders that called refreshNotices before.
    refreshNotices();
  }
  function navigateTo(view) {
    try { history.pushState({ nivelatoView: view, qgi: QGI, qgcEscape: qgcEscape }, ''); } catch (_) { /* ignore */ }
    renderView(view);
    animateView('forward');
  }
  function goBackView() {
    // Single code path: the chevron goes through history, and the popstate
    // handler below renders the previous view with the back animation.
    try { history.back(); } catch (_) { backToMainView(); }
  }
  window.addEventListener('popstate', function (e) {
    if (travelShown || pendingShown || savePromptShown) return; // auth flows own the back button
    const st = e && e.state;
    if (!st || typeof st.nivelatoView !== 'string') return; // leaving the page / foreign state
    if (typeof st.qgi === 'boolean') QGI = st.qgi;
    if (typeof st.qgcEscape === 'boolean') qgcEscape = st.qgcEscape;
    const view = st.nivelatoView;
    const dir = viewOrder(view) < viewOrder(currentView) ? 'back' : 'forward';
    renderView(view);
    animateView(dir);
  });

  function backToMainView() {
    addAccountShown = false;
    cantAddShown = false;
    companyShown = null;
    companySelectShown = false;
    reauthShown = null;
    renderForm(QGI ? 'qgi' : 'external', true);
    refreshNotices();
  }

  // QGC mode entry: the domain selector IS the root view. renderForm('qgi')
  // sets QGI + the gray theme (its main-view HTML is immediately replaced).
  // Back from a company signin returns here; back from here exits the page.
  function enterQgiDomainSelector() {
    renderForm('qgi', true);
    renderView('company-select');
    try { history.replaceState({ nivelatoView: 'company-select', qgi: true, qgcEscape: false }, ''); } catch (_) { /* ignore */ }
  }

  // Personal account escape hatch for PR: leave QGC mode and add a personal
  // (external) account. Open to every tier: after sign-in the account lands
  // on the dashboard, and upgrading is voluntary via the dashboard's
  // upgrade modal (no Pro gate on personal accounts).
  function switchToPersonalMode() {
    qgcEscape = QGI; // remember we came from the QGC screen
    renderForm('external', true);
    navigateTo('add-account');
  }

  const GOOGLE_G_SVG = '<svg width="20" height="20" viewBox="0 0 48 48" aria-hidden="true">'
    + '<path fill="#FFC107" d="M43.6 20.1H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.5 6.1 29.5 4 24 4 13 4 4 13 4 24s9 20 20 20 20-9 20-20c0-1.3-.1-2.6-.4-3.9z"/>'
    + '<path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.9 1.2 8 3l5.7-5.7C34.5 6.1 29.5 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/>'
    + '<path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-8l-6.5 5C9.5 39.6 16.2 44 24 44z"/>'
    + '<path fill="#1976D2" d="M43.6 20.1H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C36.9 39.2 44 34 44 24c0-1.3-.1-2.6-.4-3.9z"/>'
    + '</svg>';

  function showAddAccountUI() {
    navigateTo('add-account');
  }

  function renderAddAccountUI() {
    const t = window.nivT;
    const card = document.getElementById('app-card');
    if (!card) return;
    const qgi = QGI;
    card.innerHTML = langSelectorHTML()
      + '<button type="button" class="back-btn" id="addaccount-back" aria-label="' + t('go_back') + '">&#8249;</button>'
      + '<div class="split">'
      + '<div class="brand-panel">'
      + '<h1 class="logo' + (qgi ? ' qgi' : '') + '" style="font-size:32px">' + t('add_account_title') + '</h1>'
      + '<div class="tagline">' + t('add_account_sub') + '</div>'
      + '</div>'
      + '<div class="main-panel" data-envmark-card>'
      + '<form id="addaccount-form" autocomplete="on" onsubmit="return false">'
      + '<div class="field">'
      + '<label for="addaccount-email">' + t('label_email') + '</label>'
      + '<input type="email" id="addaccount-email" name="email" placeholder="' + t('ph_email') + '" autocomplete="email" />'
      + '</div>'
      + '<div class="field">'
      + '<label for="addaccount-pass">' + t('label_password') + '</label>'
      + '<input type="password" id="addaccount-pass" name="password" placeholder="' + t('ph_password') + '" autocomplete="current-password" />'
      + '</div>'
      + '<button class="btn-primary' + (qgi ? ' qgi-btn' : '') + '" id="btn-addaccount" type="submit">' + t('add_account_submit') + '</button>'
      + '</form>'
      + '<div class="or-sep"><span>' + t('or_sep') + '</span></div>'
      + '<button type="button" class="btn-google" id="btn-google">' + GOOGLE_G_SVG + '<span>' + t('signin_google') + '</span></button>'
      + (Object.keys(COMPANIES).length && !qgcEscape
          ? '<button type="button" class="btn-google" id="btn-join-company" style="margin-top:12px"><span>' + t('join_company') + '</span></button>'
          : '')
      + '<div class="error-msg" id="addaccount-error" role="alert"></div>'
      + '</div>'
      + '</div>';
    window.nivApplyLang();
    document.getElementById('addaccount-form').addEventListener('submit', doAddAccountSubmit);
    document.getElementById('btn-google').addEventListener('click', doGoogleSignIn);
    document.getElementById('addaccount-back').addEventListener('click', goBackView);
    const joinBtn = document.getElementById('btn-join-company');
    if (joinBtn) joinBtn.addEventListener('click', function () { navigateTo('company-select'); });
    const emailEl = document.getElementById('addaccount-email');
    if (emailEl) emailEl.focus();
  }

  // ---- Password-only re-auth ----
  // A sign-in case linked directly to one account: the email is fixed and
  // shown (not editable), only the password is asked. Used when tapping a
  // used-account pill, and available for any flow that needs re-auth.
  function renderReauthUI() {
    const t = window.nivT;
    const acct = reauthShown || {};
    const card = document.getElementById('app-card');
    if (!card) return;
    const qgi = QGI;
    const label = acct.displayName || acct.email || '';
    card.innerHTML = '<button type="button" class="back-btn" id="reauth-back" aria-label="' + t('go_back') + '">&#8249;</button>'
      + '<div class="split">'
      + '<div class="brand-panel">'
      + '<h1 class="logo' + (qgi ? ' qgi' : '') + '" style="font-size:32px">' + t('reauth_title') + '</h1>'
      + '<div class="tagline">' + t('reauth_sub') + '</div>'
      + '</div>'
      + '<div class="main-panel" data-envmark-card>'
      + '<div class="reauth-acct">'
      + '<span class="account-avatar">' + escapeHtml(initialsOf(label)) + '</span>'
      + '<span class="account-meta">'
      + '<span class="account-name">' + escapeHtml(acct.displayName || acct.email || '') + '</span>'
      + (acct.displayName ? '<span class="account-email">' + escapeHtml(acct.email || '') + '</span>' : '')
      + '</span>'
      + '</div>'
      + '<form id="reauth-form" autocomplete="on" onsubmit="return false">'
      + '<div class="field">'
      + '<label for="reauth-pass">' + t('label_password') + '</label>'
      + '<input type="password" id="reauth-pass" name="password" placeholder="' + t('ph_password') + '" autocomplete="current-password" />'
      + '</div>'
      + '<button class="btn-primary' + (qgi ? ' qgi-btn' : '') + '" id="btn-reauth" type="submit">' + t('reauth_submit') + '</button>'
      + '</form>'
      + '<button type="button" class="btn-link" id="reauth-switch">' + t('reauth_switch') + '</button>'
      + '<div class="error-msg" id="reauth-error" role="alert"></div>'
      + '</div>'
      + '</div>';
    window.nivApplyLang();
    document.getElementById('reauth-form').addEventListener('submit', doReauthSubmit);
    document.getElementById('reauth-back').addEventListener('click', goBackView);
    document.getElementById('reauth-switch').addEventListener('click', backToMainView);
    const passEl = document.getElementById('reauth-pass');
    if (passEl) passEl.focus();
  }

  function reauthError(msg) {
    const errEl = document.getElementById('reauth-error');
    if (errEl) { errEl.textContent = msg; errEl.classList.add('visible'); }
  }

  async function doReauthSubmit(e) {
    if (e) e.preventDefault();
    if (authBusy) return;
    const acct = reauthShown;
    if (!acct || !acct.email) { backToMainView(); return; }
    authBusy = true;
    const t = window.nivT;
    const btn = document.getElementById('btn-reauth');
    const errEl = document.getElementById('reauth-error');
    if (errEl) errEl.classList.remove('visible');
    if (btn) { btn.disabled = true; btn.textContent = t('btn_login_busy'); }
    const pass = document.getElementById('reauth-pass').value || '';
    if (!pass) {
      reauthError(friendlyError('auth/missing-password'));
      if (btn) { btn.disabled = false; btn.textContent = t('reauth_submit'); }
      authBusy = false;
      return;
    }
    // Persistence choice first, then the sign-in (see doLogin).
    promptPersistenceThen(async () => {
      try {
        const cred = await signInWithEmailAndPassword(auth, acct.email, pass);
        try {
          const _dn = (cred.user && cred.user.displayName) || '';
          saveUsedAccount(acct.email, _dn, QGI ? 'qgc' : 'personal');
        } catch (_) { /* ignore */ }
        reauthShown = null;
        await postAuthRedirect();
      } catch (err) {
        // The prompt replaced the reauth screen; rebuild it for the error.
        renderReauthUI();
        reauthError(friendlyError(err && err.code));
        authBusy = false;
      }
    });
  }

  // QGC check for added accounts: the signed-in user must be QGC-verified
  // (users/{uid}.isQGC, the same flag the QGI signup flow writes).
  async function isQgcVerified(uid) {
    try {
      const snap = await getDoc(doc(db, 'users/' + uid));
      return !!(snap.exists() && snap.data() && snap.data().isQGC === true);
    } catch (_) { return false; }
  }

  // Shared post-signin path for the add-account screen (email or Google).
  // Seed the company-theme fast-path flag for the app pages.
  // QGC users get the gray theme; everyone else gets standard Nivelato.
  // Best-effort: the app pages re-resolve from the user doc anyway.
  function seedCompanyThemeFlag(userData) {
    try {
      const qgc = !!userData && (userData.isQGC === true || userData.company === 'qgc');
      localStorage.setItem('nivelato_company_theme', qgc ? 'qgc' : 'standard');
    } catch (_) { /* ignore */ }
  }

  async function finishAddAccountSignIn(user) {
    const t = window.nivT;
    const email = (user && user.email) || '';
    if (QGI) {
      const ok = await isQgcVerified(user.uid);
      if (!ok) {
        try { await signOut(auth); } catch (_) { /* ignore */ }
        authBusy = false;
        navigateTo('cant-add');
        return;
      }
      markQgcAuthed();
      seedCompanyThemeFlag({ isQGC: true });
    } else {
      // Non-QGI add-account: best-effort doc read to seed the theme flag.
      try {
        const snap = await getDoc(doc(db, 'users', user.uid));
        seedCompanyThemeFlag(snap.exists() ? snap.data() : null);
      } catch (_) { /* app pages re-resolve */ }
    }
    try {
      const _dn = (user && user.displayName) || '';
      saveUsedAccount(email, _dn, QGI ? 'qgc' : 'personal');
    } catch (_) { /* ignore */ }
    addAccountShown = false;
    // The persistence choice was already applied before this sign-in ran
    // (both add-account callers gate on promptPersistenceThen).
    await postAuthRedirect();
  }

  function addAccountError(msg) {
    const errEl = document.getElementById('addaccount-error');
    if (errEl) { errEl.textContent = msg; errEl.classList.add('visible'); }
  }

  async function doAddAccountSubmit(e) {
    if (e) e.preventDefault();
    if (authBusy) return;
    authBusy = true;
    const t = window.nivT;
    const btn = document.getElementById('btn-addaccount');
    const errEl = document.getElementById('addaccount-error');
    if (errEl) errEl.classList.remove('visible');
    if (btn) { btn.disabled = true; btn.textContent = t('btn_login_busy'); }
    const email = (document.getElementById('addaccount-email').value || '').trim();
    const pass = document.getElementById('addaccount-pass').value || '';
    const invalid = !email ? 'auth/missing-email'
      : (email.indexOf('@') < 0 ? 'auth/invalid-email'
      : (!pass ? 'auth/missing-password' : null));
    if (invalid) {
      addAccountError(friendlyError(invalid));
      if (btn) { btn.disabled = false; btn.textContent = t('add_account_submit'); }
      authBusy = false;
      return;
    }
    // Persistence choice first, then the sign-in (see doLogin).
    promptPersistenceThen(async () => {
      try {
        const cred = await signInWithEmailAndPassword(auth, email, pass);
        await finishAddAccountSignIn(cred.user);
      } catch (err) {
        // The prompt replaced the add-account screen; rebuild for the error.
        renderAddAccountUI();
        addAccountError(friendlyError(err && err.code));
        authBusy = false;
      }
    });
  }

  async function doGoogleSignIn() {
    if (authBusy) return;
    authBusy = true;
    const t = window.nivT;
    const btn = document.getElementById('btn-google');
    const errEl = document.getElementById('addaccount-error');
    if (errEl) errEl.classList.remove('visible');
    if (btn) btn.disabled = true;
    // Persistence choice first, then the sign-in (see doLogin). The
    // choice click is the user gesture; setPersistence resolves locally
    // before the popup opens.
    promptPersistenceThen(async () => {
      try {
        const provider = new GoogleAuthProvider();
        const cred = await signInWithPopup(auth, provider);
        await finishAddAccountSignIn(cred.user);
      } catch (err) {
        const code = err && err.code;
        // The prompt replaced the add-account screen; rebuild it so the
        // user lands back where they started.
        renderAddAccountUI();
        // User dismissed the popup: not an error worth surfacing.
        if (code !== 'auth/popup-closed-by-user' && code !== 'auth/cancelled-popup-request') {
          addAccountError(friendlyError(code));
        }
        authBusy = false;
      }
    });
  }

  function showCantAddUI() {
    navigateTo('cant-add');
  }

  function renderCantAddUI() {
    const t = window.nivT;
    const card = document.getElementById('app-card');
    if (!card) return;
    card.innerHTML = langSelectorHTML()
      + '<button type="button" class="back-btn" id="cantadd-back" aria-label="' + t('go_back') + '">&#8249;</button>'
      + '<div class="cantadd-row">'
      + '<div>'
      + '<h1 class="cantadd-title">' + t('cant_add_title') + '</h1>'
      + '<p class="cantadd-msg">' + t('cant_add_msg') + '</p>'
      + '</div>'
      + '<button type="button" class="btn-google" id="btn-cantadd-back"><span>' + t('go_back') + '</span></button>'
      + '</div>';
    window.nivApplyLang();
    const go = function () { goBackView(); };
    document.getElementById('cantadd-back').addEventListener('click', go);
    document.getElementById('btn-cantadd-back').addEventListener('click', go);
  }

  // ---- "Join a company" selector view ----
  // Lists approved companies (COMPANIES only), nearest-first when user
  // coords are known. NOT PR-gated; the approval list itself is the gate.
  // Manual domain entry at the bottom can only reach approved companies.
  function normalizeDomain(raw) {
    return (raw || '').toLowerCase().trim()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .split('/')[0]
      .split('?')[0];
  }
  function findCompanyByDomain(domain) {
    var d = normalizeDomain(domain);
    if (!d) return null;
    var ids = Object.keys(COMPANIES);
    for (var i = 0; i < ids.length; i++) {
      var c = COMPANIES[ids[i]];
      var domains = c.domains || [];
      for (var j = 0; j < domains.length; j++) {
        if (normalizeDomain(domains[j]) === d) return ids[i];
      }
    }
    return null;
  }
  // Ephemeral company-select UI state. renderCompanySelectUI rebuilds the
  // card with innerHTML on every render (view entry, language change, geo
  // re-sort, history back), which used to reset the companies list scroll
  // and the domain form: Add personal account -> back landed on a fresh
  // selector. Listeners bound in the render keep this snapshot current and
  // the render restores from it (same idea as renderForm's collectValues).
  // Language and the QGI mode flag need no snapshot: language lives in the
  // classic script's store and QGI/qgcEscape ride the history state.
  const companySelectUiState = { scroll: 0, domainOpen: false, domainValue: '' };
  function renderCompanySelectUI() {
    const t = window.nivT;
    const card = document.getElementById('app-card');
    if (!card) return;
    const qgi = QGI;
    // QGC mode entry: the selector is titled "Entrar con..." and shows only
    // the approved pills (clean, per the QGC mockup). Outside QGC mode it is
    // the "Join a company" flow with Nearby header + manual domain entry.
    function pillHTML(c) {
      const loc = c.location && c.location.label
        ? '<span class="account-kind">' + escapeHtml(c.location.label) + '</span>' : '';
      return '<button type="button" class="account-pill" data-select-company="' + escapeHtml(c.id) + '">'
        + '<span class="account-avatar account-avatar-logo"><img src="' + escapeHtml(c.logo) + '" alt="' + escapeHtml(c.name) + '" /></span>'
        + '<span class="account-meta"><span class="account-name">' + escapeHtml(c.name) + '</span>' + loc + '</span></button>';
    }
    const sorted = sortedCompanies();
    const pills = sorted.map(pillHTML).join('');
    // Nearby separation (Oct 18): with the visitor's coords known, the
    // companies within 50 km get their own Nearby group and the rest sit
    // under All companies, instead of every company wearing the Nearby
    // label. No coords (or only one group) keeps the single list.
    let groupedPills = null;
    if (!qgi && userCoords) {
      const near = [], far = [];
      sorted.forEach(function (c) {
        if (c.location && haversineKm(userCoords, c.location) <= 50) near.push(c); else far.push(c);
      });
      if (near.length && far.length) {
        groupedPills = '<div class="accounts-title" style="margin:2px 0 8px">' + t('nearby') + '</div>'
          + near.map(pillHTML).join('')
          + '<div class="accounts-title" style="margin:16px 0 8px">' + t('all_companies') + '</div>'
          + far.map(pillHTML).join('');
      }
    }
    if (qgi) {
      // QGC mockup layout: left = Nivelato branding + PR-only notice + logo,
      // right = "Entrar con..." label + company pills. No back button (root view).
      card.innerHTML = langSelectorHTML()
        + '<div class="split">'
        + '<div class="brand-panel" style="text-align:center">'
        + '<h1 class="logo">Nivelato<span class="adot">.</span></h1>'
        + '<div class="tagline">' + t('tagline_qgc_brand') + '</div>'
        + '</div>'
        + '<div class="main-panel pinned-panel" data-envmark-card>'
        + '<div class="accounts-title">' + t('signin_with') + '</div>'
        + '<div id="company-select-list" class="scroll-region">' + pills
        + '</div>'
        + '<button type="button" class="account-pill pinned-action" id="btn-personal-account">'
        + '<span class="account-avatar"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="8" r="4"/><path d="M4 21c0-4 3.6-6.5 8-6.5s8 2.5 8 6.5"/></svg></span>'
        + '<span class="account-meta"><span class="account-name">' + t('personal_account') + '</span></span></button>'
        + '</div>'
        + '</div>';
    } else {
      const selTitle = t('choose_company');
      card.innerHTML = langSelectorHTML()
        + '<button type="button" class="back-btn" id="companyselect-back" aria-label="' + t('go_back') + '">&#8249;</button>'
        + '<div class="split">'
        + '<div class="brand-panel">'
        + '<h1 class="logo" style="font-size:32px">' + selTitle + '</h1>'
        + '</div>'
        + '<div class="main-panel" data-envmark-card>'
        + (groupedPills ? '' : '<div class="accounts-title">' + t('nearby') + '</div>')
        + '<div id="company-select-list" class="scroll-region">' + (groupedPills || pills) + '</div>'
        + '<button type="button" class="btn-google" id="btn-another-company" style="margin-top:16px"><span>' + t('or_signin_another') + '</span></button>'
        + '<form id="company-domain-form" style="display:none;margin-top:12px" onsubmit="return false">'
        + '<div class="field">'
        + '<input type="text" id="company-domain-input" placeholder="' + escapeHtml(t('company_domain_ph')) + '" autocomplete="off" autocapitalize="off" spellcheck="false" />'
        + '</div>'
        + '<button type="submit" class="btn-primary" id="btn-find-company" style="margin-top:12px"><span>' + t('find_company') + '</span></button>'
        + '<div class="error-msg" id="company-domain-error" role="alert"></div>'
        + '</form>'
        + '</div>'
        + '</div>';
    }
    window.nivApplyLang();
    if (!qgi) {
      document.getElementById('companyselect-back').addEventListener('click', goBackView);
    } else {
      // Personal account option for PR: drop out of QGC mode into the
      // standard external (personal) sign-in flow.
      const pb = document.getElementById('btn-personal-account');
      if (pb) pb.addEventListener('click', switchToPersonalMode);
    }
    document.getElementById('company-select-list').addEventListener('click', function (e) {
      const b = e.target && e.target.closest ? e.target.closest('[data-select-company]') : null;
      if (!b) return;
      const id = b.getAttribute('data-select-company');
      if (id && COMPANIES[id]) showCompanyUI(id);
    });
    if (!qgi) {
      document.getElementById('btn-another-company').addEventListener('click', function () {
        const f = document.getElementById('company-domain-form');
        const showing = f.style.display !== 'none';
        f.style.display = showing ? 'none' : 'block';
        companySelectUiState.domainOpen = !showing;
        if (!showing) {
          const inp = document.getElementById('company-domain-input');
          const err = document.getElementById('company-domain-error');
          err.classList.remove('visible'); err.textContent = '';
          if (inp) inp.focus();
        }
      });
      document.getElementById('company-domain-form').addEventListener('submit', function () {
        const inp = document.getElementById('company-domain-input');
        const err = document.getElementById('company-domain-error');
        const id = findCompanyByDomain(inp ? inp.value : '');
        if (id) {
          showCompanyUI(id);
        } else {
          err.textContent = t('company_not_found');
          err.classList.add('visible');
        }
      });
    }
    // Restore the snapshotted UI state (see companySelectUiState above) and
    // keep it current: without this, every innerHTML rebuild (Add personal
    // account -> back, language toggle, geo re-sort) reset the list scroll
    // and closed/cleared the domain form.
    const listEl = document.getElementById('company-select-list');
    if (listEl) {
      listEl.scrollTop = companySelectUiState.scroll;
      listEl.addEventListener('scroll', function () {
        companySelectUiState.scroll = listEl.scrollTop;
      }, { passive: true });
    }
    if (!qgi) {
      const dForm = document.getElementById('company-domain-form');
      const dInp = document.getElementById('company-domain-input');
      if (dForm && companySelectUiState.domainOpen) dForm.style.display = 'block';
      if (dInp) {
        if (companySelectUiState.domainValue) dInp.value = companySelectUiState.domainValue;
        dInp.addEventListener('input', function () {
          companySelectUiState.domainValue = dInp.value;
        });
      }
    }
    ensureUserCoords(); // lazy proximity; re-renders nearest-first when coords land
  }

  // ---- Company-branded signin view ----
  // Left: company name + custom signin text + custom disclaimer.
  // Right: back chevron + company pill (context, not tappable) + email/password form.
  function showCompanyUI(id) {
    if (!COMPANIES[id]) return;
    navigateTo('company:' + id);
  }

  // ---- Webhook-driven custom company signin ----
  //
  // ARCHITECTURE (Giulia's rule): the Nivelato account ALWAYS stands as the
  // identity, even with custom company steps. The webhook adds verification
  // steps; it does NOT replace authentication. It must return a Firebase
  // custom token for the user's Nivelato account.
  //
  // How a company integrates (hand this to the company dev):
  // 1. We provision the approved company a Firebase Admin SDK service account
  //    (or a Nivelato backend endpoint that mints on their behalf). With it
  //    they mint Firebase custom tokens for their users' Nivelato accounts:
  //    admin.auth().createCustomToken(nivelatoUid).
  // 2. They implement two HTTPS endpoints (one URL may handle both):
  //
  //    SPEC (handshake): POST { company: "<id>", lang: "es"|"en", mode: "spec" }
  //    returns, e.g.:
  //    {
  //      "steps": [
  //        { "id": "email", "type": "email", "label": "Email" },
  //        { "id": "password", "type": "password", "label": "Password" },
  //        { "id": "employee_id", "type": "text", "label": "Employee ID",
  //          "placeholder": "QGC-1234", "required": true }
  //      ],
  //      "baseAuth": "nivelato",
  //      "submit": { "url": "https://company.com/api/verify", "method": "POST" },
  //      "notice": "Optional extra notice text for this signin."
  //    }
  //    Supported step types: "email", "password", "text", "tel". Unknown
  //    types are ignored with a console warning. All labels, placeholders
  //    and notices come from the webhook; we do not localize custom fields.
  //    "baseAuth": "nivelato" (optional) means: run our standard Firebase
  //    email/password FIRST, then render these steps (e.g. a 2FA code on top
  //    of email/password). Omit it when the company verifies fully on their
  //    side (SAML/IdP handshake, employee-ID lookup, ...).
  //
  //    SUBMIT: POST { company, lang, uid, fields: { stepId: value } }
  //      - uid is the Firebase uid when baseAuth ran first, else null.
  //    returns { "ok": true, "customToken": "<firebase-custom-token>" }
  //    or      { "ok": false, "error": "human-readable message" }.
  //
  // 3. The login page calls signInWithCustomToken(customToken). The resulting
  //    Firebase user IS the Nivelato account: same users/{uid} doc, same
  //    isQGC checks, same everything downstream. The webhook NEVER creates a
  //    session by itself: no token, no signin.
  //
  // Failure semantics: the spec fetch times out after 8s, fails, or returns
  // an invalid spec -> we fall back to the standard email/password form (a
  // down webhook never hard-blocks signin). A failed submit shows the error
  // inline; if baseAuth already signed the user in, we sign them back out so
  // a failed extra step cannot leave a half-verified session behind.
  var companySpecCache = {}; // companyId -> validated spec, or null when the fetch failed
  var COMPANY_SPEC_TIMEOUT_MS = 8000;
  var COMPANY_STEP_TYPES = { email: 'email', password: 'password', text: 'text', tel: 'tel' };

  function fetchCompanySigninSpec(companyId) {
    const company = COMPANIES[companyId];
    if (!company || !company.signinWebhook) return Promise.resolve(null);
    const lang = (window.nivGetLang && window.nivGetLang()) || 'es';
    let timer = null;
    let ctrl = null;
    try { ctrl = new AbortController(); } catch (_) { ctrl = null; }
    const fetchOpts = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ company: companyId, lang: lang, mode: 'spec' })
    };
    if (ctrl) {
      fetchOpts.signal = ctrl.signal;
      timer = setTimeout(function () { try { ctrl.abort(); } catch (_) {} }, COMPANY_SPEC_TIMEOUT_MS);
    }
    const done = function () { if (timer) clearTimeout(timer); };
    return fetch(company.signinWebhook, fetchOpts).then(function (r) {
      done();
      if (!r.ok) return null;
      return r.json().catch(function () { return null; });
    }).then(function (spec) {
      return isValidCompanySpec(spec) ? spec : null;
    }).catch(function () { done(); return null; });
  }

  function isValidCompanySpec(spec) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec)) return false;
    if (!Array.isArray(spec.steps)) return false;
    if (!spec.submit || typeof spec.submit !== 'object' || typeof spec.submit.url !== 'string' || !spec.submit.url) return false;
    const kept = [];
    for (let i = 0; i < spec.steps.length; i++) {
      const s = spec.steps[i];
      if (!s || typeof s !== 'object' || typeof s.id !== 'string' || !s.id) continue;
      if (!COMPANY_STEP_TYPES[s.type]) { try { console.warn('[nivelato] unknown company step type ignored:', s.type); } catch (_) {} continue; }
      kept.push(s);
    }
    if (!kept.length) return false;
    spec.steps = kept;
    return true;
  }

  // Outside-PR detection for the company travel notice. Uses the same geo
  // signal that drives QGC mode: PR timezone counts as inside PR; otherwise
  // the resolved country (Cloudflare-injected or background lookup) decides.
  // Returns true when resolved as outside PR, false when inside, null while
  // geo is still unresolved (the notice stays hidden until then).
  function outsidePRState() {
    if (_tzIsPR) return false;
    const cc = (country != null) ? country : _injectedCc;
    if (cc == null) return null;
    return cc !== 'PR';
  }

  // Shows/hides the outside-PR travel notice on the company signin screen
  // without touching the form (safe to call when background geo settles).
  function updateCompanyTravelNotice() {
    const el = document.getElementById('company-travel-notice');
    if (!el || !companyShown) return;
    const company = COMPANIES[companyShown];
    const show = !!company && company.travelNotice !== false && outsidePRState() === true;
    el.style.display = show ? '' : 'none';
  }

  function renderCompanyUI() {
    const t = window.nivT;
    const card = document.getElementById('app-card');
    if (!card || !companyShown) return;
    const company = COMPANIES[companyShown];
    if (!company) return;
    const qgi = QGI;
    card.innerHTML = '<div class="company-single" data-envmark-card data-company-id="' + escapeHtml(companyShown) + '">'
      + '<div class="company-head">'
      + '<button type="button" class="back-btn" id="company-back" aria-label="' + t('go_back') + '">&#8249;</button>'
      + '<div class="account-pill">'
      + '<span class="account-avatar account-avatar-logo"><img src="' + escapeHtml(company.logo) + '" alt="' + escapeHtml(company.name) + '" /></span>'
      + '<span class="account-meta"><span class="account-name">' + escapeHtml(company.name) + '</span></span>'
      + '</div>'
      + langSelectorHTML()
      + '</div>'
      + '<div class="card-scrollzone">'
      + '<h1 class="logo company-title' + (qgi ? ' qgi' : '') + '">' + escapeHtml(company.name) + '</h1>'
      + '<button type="button" class="company-details-link" id="company-details-link"><span>' + t('company_details') + '</span><span class="company-details-chev" aria-hidden="true">&#8250;</span></button>'
      + '<div id="company-form-area"></div>'
      + '</div>'
      + '</div>';
    window.nivApplyLang();
    document.getElementById('company-back').addEventListener('click', goBackView);
    const detailsLink = document.getElementById('company-details-link');
    if (detailsLink) detailsLink.addEventListener('click', function () { navigateTo('company-details:' + companyShown); });
    renderCompanyFormArea();
    updateCompanyTravelNotice();
  }

  // Decides which form goes in the area: webhook spec (cached or fetched),
  // falling back to the standard email/password form when there is no
  // webhook or the spec fetch failed. Never throws; never blocks signin.
  // ---- Company Details view (dedicated page, Oct 17, 2026) ----
  // Everything the old <details> dropdown carried, plus the record
  // fields the sign-in screen did not show: location and sign-in
  // domain. Read-only, exactly like the dropdown was. The travel
  // notice element lives here now (it rides the company record);
  // updateCompanyTravelNotice() targets it as before.
  function renderCompanyInfoUI() {
    const t = window.nivT;
    const card = document.getElementById('app-card');
    if (!card || !companyInfoShown) return;
    const company = COMPANIES[companyInfoShown];
    if (!company) return;
    const loc = (company.location && company.location.label)
      ? '<div class="company-info-row"><span class="company-info-label">' + t('company_location') + '</span><span class="company-info-value">' + escapeHtml(company.location.label) + '</span></div>' : '';
    const doms = (company.domains && company.domains.length)
      ? '<div class="company-info-row"><span class="company-info-label">' + t('company_domain') + '</span><span class="company-info-value">' + escapeHtml(company.domains.join(', ')) + '</span></div>' : '';
    card.innerHTML = '<div class="company-single" data-envmark-card data-company-id="' + escapeHtml(companyInfoShown) + '">'
      + '<div class="company-head">'
      + '<button type="button" class="back-btn" id="companyinfo-back" aria-label="' + t('go_back') + '">&#8249;</button>'
      + '<div class="account-pill">'
      + '<span class="account-avatar account-avatar-logo"><img src="' + escapeHtml(company.logo) + '" alt="' + escapeHtml(company.name) + '" /></span>'
      + '<span class="account-meta"><span class="account-name">' + escapeHtml(company.name) + '</span></span>'
      + '</div>'
      + langSelectorHTML()
      + '</div>'
      + '<div class="card-scrollzone">'
      + '<div class="company-info-label" style="margin-bottom:6px">' + t('company_details') + '</div>'
      + '<h1 class="logo company-title" style="margin-bottom:16px">' + escapeHtml(company.name) + '</h1>'
      + loc + doms
      + '<div class="tagline">' + escapeHtml(companyText(company, 'signinText')) + '</div>'
      + '<div class="company-employee-notice">' + escapeHtml(company.employeeNoticeKey ? t(company.employeeNoticeKey) : (company.employeeNotice || '')) + '</div>'
      + '<div class="company-inquiry">' + escapeHtml(companyText(company, 'inquiryText')) + '</div>'
      + '<div class="company-travel-notice" id="company-travel-notice" style="display:none">' + t('outside_pr_notice') + '</div>'
      + '</div>'
      + '</div>';
    window.nivApplyLang();
    document.getElementById('companyinfo-back').addEventListener('click', goBackView);
    updateCompanyTravelNotice();
  }

  function renderCompanyFormArea() {
    const area = document.getElementById('company-form-area');
    const company = companyShown && COMPANIES[companyShown];
    if (!area || !company) return;
    const id = companyShown;
    if (company.signinWebhook && companySpecCache[id] === undefined) {
      area.innerHTML = '<div class="niv-spinner" role="status" aria-label="' + escapeHtml(window.nivT('loading_label')) + '"></div>';
      fetchCompanySigninSpec(id).then(function (spec) {
        companySpecCache[id] = spec; // null on failure -> standard form fallback
        if (companyShown === id && document.getElementById('company-form-area')) renderCompanyFormArea();
      });
      return;
    }
    const spec = (company.signinWebhook && companySpecCache[id]) || null;
    if (spec && spec.baseAuth === 'nivelato') {
      // Extra steps on top of email/password: standard form first; a
      // successful password signin flows into the webhook's extra steps.
      renderStandardCompanyForm(area, company, spec);
    } else if (spec) {
      renderCustomCompanyForm(area, company, spec, null);
    } else {
      renderStandardCompanyForm(area, company, null);
    }
  }

  // Standard email/password form. When pendingSpec is set (spec.baseAuth ===
  // 'nivelato'), a successful password signin flows into the webhook's extra
  // steps instead of finishing the signin.
  function renderStandardCompanyForm(area, company, pendingSpec) {
    const t = window.nivT;
    const qgi = QGI;
    const signinLabel = companyText(company, 'signinButton');
    // novalidate: doCompanySubmit owns validation so a malformed email
    // reaches the designed err_invalid_email message (m25) instead of
    // being swallowed by native type=email validation before submit.
    area.innerHTML = '<form id="company-form" autocomplete="on" novalidate onsubmit="return false">'
      + '<div class="field">'
      + '<label for="company-email">' + t('label_email') + '</label>'
      + '<input type="email" id="company-email" name="email" placeholder="' + t('ph_email') + '" autocomplete="email" />'
      + '</div>'
      + '<div class="field">'
      + '<label for="company-pass">' + t('label_password') + '</label>'
      + '<input type="password" id="company-pass" name="password" placeholder="&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;&#8226;" autocomplete="current-password" />'
      + '</div>'
      + '<button class="btn-primary' + (qgi ? ' qgi-btn' : '') + '" id="btn-company" type="submit">' + escapeHtml(signinLabel) + '</button>'
      + '<div class="error-msg" id="company-error" role="alert"></div>'
      + '</form>';
    document.getElementById('company-form').addEventListener('submit', function (e) { doCompanySubmit(e, pendingSpec); });
    const emailEl = document.getElementById('company-email');
    if (emailEl) emailEl.focus();
  }

  // Webhook-defined steps, rendered in order. All labels come from the spec
  // (never localized here); every string is escaped, never raw innerHTML.
  function renderCustomCompanyForm(area, company, spec, baseUser) {
    const qgi = QGI;
    const signinLabel = companyText(company, 'signinButton');
    let html = '';
    if (spec.notice) html += '<div class="company-inquiry">' + escapeHtml(String(spec.notice)) + '</div>';
    html += '<form id="company-form" autocomplete="on" onsubmit="return false">';
    spec.steps.forEach(function (s) {
      const fid = 'cc-' + String(s.id).replace(/[^a-zA-Z0-9_-]/g, '_');
      const inputType = COMPANY_STEP_TYPES[s.type] || 'text';
      html += '<div class="field">'
        + '<label for="' + escapeHtml(fid) + '">' + escapeHtml(String(s.label || s.id)) + '</label>'
        + '<input type="' + inputType + '" id="' + escapeHtml(fid) + '"'
        + ' placeholder="' + escapeHtml(String(s.placeholder || '')) + '"'
        + (s.required ? ' required aria-required="true"' : '')
        + ' data-step-id="' + escapeHtml(String(s.id)) + '" />'
        + '</div>';
    });
    html += '<button class="btn-primary' + (qgi ? ' qgi-btn' : '') + '" id="btn-company" type="submit">' + escapeHtml(signinLabel) + '</button>'
      + '<div class="error-msg" id="company-error" role="alert"></div>'
      + '</form>';
    area.innerHTML = html;
    document.getElementById('company-form').addEventListener('submit', function (e) { doCompanyCustomSubmit(e, spec, baseUser); });
    const first = area.querySelector('input');
    if (first) first.focus();
  }

  // Outside-PR company signin: the Nivelato account is established, then the
  // user requests the travel link instead of going straight to the dashboard.
  // The 30-day window in the notice is the travel grant duration: the emailed
  // link redeems into a 30-day grant (see storeTravelGrant / qgcTravelValid).
  async function routeCompanyTravelFlow(user) {
    try {
      const email = (user && user.email) || '';
      const _dn = (user && user.displayName) || '';
      saveUsedAccount(email, _dn, QGI ? 'qgc' : 'personal');
    } catch (_) { /* ignore */ }
    authBusy = false;
    companyShown = null;
    showTravelUI();
  }

  // True when a company signin should detour through the travel link flow:
  // geo resolved outside PR, the company didn't opt out, and neither this
  // device's cache nor the signed-in account's server-side travel grant
  // (users/{uid}.travelGrant) is valid. The account check is what lets a
  // new device or browser inherit a grant earned elsewhere (2026-11-09).
  async function companyNeedsTravel(company, uid) {
    if (!company || company.travelNotice === false) return false;
    if (outsidePRState() !== true) return false;
    return !(await travelGrantValidFor(uid));
  }

  // Company signin submit: email/password, then the shared QGC post-signin path
  // (isQGC check, cant-add error for non-QGC in QGC mode, save-login prompt).
  // With pendingSpec (baseAuth 'nivelato'), success flows into the webhook's
  // extra steps instead of finishing here.
  async function doCompanySubmit(e, pendingSpec) {
    if (e) e.preventDefault();
    if (authBusy) return;
    authBusy = true;
    const company = companyShown && COMPANIES[companyShown];
    const btnLabel = company ? companyText(company, 'signinButton') : window.nivT('btn_login');
    const btn = document.getElementById('btn-company');
    const errEl = document.getElementById('company-error');
    if (errEl) errEl.classList.remove('visible');
    if (btn) { btn.disabled = true; }
    try {
      const email = (document.getElementById('company-email').value || '').trim();
      const pass = (document.getElementById('company-pass').value || '') || '';
      if (!email) { throw { code: 'auth/missing-email' }; }
      if (email.indexOf('@') < 0) { throw { code: 'auth/invalid-email' }; }
      if (!pass) { throw { code: 'auth/missing-password' }; }
      const cred = await signInWithEmailAndPassword(auth, email, pass);
      if (pendingSpec) {
        // baseAuth mode: Nivelato identity established; now the webhook's extra steps.
        authBusy = false;
        const area = document.getElementById('company-form-area');
        if (area && company) renderCustomCompanyForm(area, company, pendingSpec, cred.user);
        return;
      }
      if (await companyNeedsTravel(company, cred.user && cred.user.uid)) {
        await routeCompanyTravelFlow(cred.user);
        return;
      }
      companyShown = null;
      await finishAddAccountSignIn(cred.user);
    } catch (err) {
      companyError(friendlyError(err && err.code));
      if (btn) { btn.disabled = false; btn.textContent = btnLabel; }
      authBusy = false;
    }
  }

  // Webhook custom-step submit: POST the collected fields; the webhook must
  // answer with a Firebase custom token for the user's Nivelato account.
  async function doCompanyCustomSubmit(e, spec, baseUser) {
    if (e) e.preventDefault();
    if (authBusy) return;
    authBusy = true;
    const t = window.nivT;
    const companyId = companyShown;
    const company = companyId && COMPANIES[companyId];
    const btnLabel = company ? companyText(company, 'signinButton') : t('btn_login');
    const btn = document.getElementById('btn-company');
    const errEl = document.getElementById('company-error');
    if (errEl) errEl.classList.remove('visible');
    if (btn) { btn.disabled = true; }
    const fail = async function (msg) {
      // A failed extra step must not leave a half-verified session behind.
      try { await signOut(auth); } catch (_) { /* ignore */ }
      companyError(msg);
      if (btn) { btn.disabled = false; btn.textContent = btnLabel; }
      authBusy = false;
    };
    try {
      if (!company || !spec || !spec.submit || !spec.submit.url) throw new Error('bad-spec');
      const fields = {};
      for (let i = 0; i < spec.steps.length; i++) {
        const s = spec.steps[i];
        const el = document.querySelector('[data-step-id="' + String(s.id).replace(/"/g, '') + '"]');
        const val = ((el && el.value) || '').trim();
        if (s.required && !val) { await fail(t('field_required')); return; }
        fields[s.id] = val;
      }
      const uid = (baseUser && baseUser.uid) || (auth.currentUser && auth.currentUser.uid) || null;
      const lang = (window.nivGetLang && window.nivGetLang()) || 'es';
      const r = await fetch(spec.submit.url, {
        method: (spec.submit.method || 'POST').toUpperCase(),
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ company: companyId, lang: lang, uid: uid, fields: fields })
      });
      if (!r.ok) throw new Error('submit-failed');
      const res = await r.json().catch(function () { return null; });
      if (!res || res.ok !== true || typeof res.customToken !== 'string' || !res.customToken) {
        await fail((res && res.error) ? String(res.error) : friendlyError('auth/webhook-verify-failed'));
        return;
      }
      const cred = await signInWithCustomToken(auth, res.customToken);
      if (await companyNeedsTravel(company, cred.user && cred.user.uid)) {
        await routeCompanyTravelFlow(cred.user);
        return;
      }
      companyShown = null;
      await finishAddAccountSignIn(cred.user);
    } catch (err) {
      await fail(friendlyError(err && err.code));
    }
  }

  function companyError(msg) {
    const errEl = document.getElementById('company-error');
    if (errEl) { errEl.textContent = msg; errEl.classList.add('visible'); }
  }

  function showTravelUI() {
    travelShown = true;
    document.body.classList.add('qgc-theme');
    const _tc = document.querySelector('meta[name="theme-color"]');
    if (_tc) _tc.setAttribute('content', '#0b0b0e');
    renderTravelUI();
  }

  function renderTravelUI() {
    const t = window.nivT;
    const card = document.getElementById('app-card');
    if (!card) return;
    const prevEmail = (document.getElementById('travel-email') || {}).value || '';
    let prefill = prevEmail;
    if (!prefill) { try { prefill = (auth.currentUser && auth.currentUser.email) || ''; } catch (_) {} }
    const safePrefill = String(prefill).replace(/"/g, '&quot;');
    let bodyHtml;
    if (travelSent) {
      bodyHtml = '<div style="text-align:center">'
        + '<div style="font-size:40px;margin-bottom:12px">✉️</div>'
        + '<div class="tagline" style="margin-bottom:8px">' + t('travel_sent_title') + '</div>'
        + '<p class="travel-body">' + t('travel_sent_body') + '</p>'
        + '</div>';
    } else {
      bodyHtml = '<p class="travel-body">' + t('travel_body') + '</p>'
        + '<form id="travel-form" autocomplete="on" onsubmit="return false">'
        + '<div class="field">'
        + '<label for="travel-email">' + t('label_email') + '</label>'
        + '<input type="email" id="travel-email" name="email" placeholder="' + t('ph_email') + '" autocomplete="email" value="' + safePrefill + '" />'
        + '</div>'
        + '<button class="btn-primary qgi-btn" id="btn-travel-send" type="submit">' + t('travel_send') + '</button>'
        + '</form>'
        + '<div class="error-msg" id="travel-error" role="alert"></div>';
    }
    card.innerHTML = langSelectorHTML()
      + '<h1 class="logo qgi">Quality Glass</h1>'
      + '<div class="tagline">' + t('travel_title') + '</div>'
      + '<div class="card-scrollzone">'
      + bodyHtml
      + '<div style="text-align:center;margin-top:16px"><a href="#" id="travel-back" class="forgot-link">' + t('travel_back') + '</a></div>'
      + '</div>';
    if (travelLinkError && !travelSent) {
      const errEl = document.getElementById('travel-error');
      if (errEl) { errEl.textContent = t('travel_err_link'); errEl.classList.add('visible'); }
      travelLinkError = false;
    }
    window.nivApplyLang();
    const form = document.getElementById('travel-form');
    if (form) form.addEventListener('submit', doSendTravelLink);
    document.getElementById('travel-back').addEventListener('click', function (e) {
      e.preventDefault();
      travelShown = false;
      renderForm('external', true);
      refreshNotices();
    });
  }

  async function doSendTravelLink(e) {
    if (e) e.preventDefault();
    const t = window.nivT;
    const btn = document.getElementById('btn-travel-send');
    const errEl = document.getElementById('travel-error');
    const email = ((document.getElementById('travel-email') || {}).value || '').trim();
    if (errEl) errEl.classList.remove('visible');
    if (!email || email.indexOf('@') < 0 || email.indexOf('.') < 0) {
      if (errEl) { errEl.textContent = t('travel_err_email'); errEl.classList.add('visible'); }
      return;
    }
    if (btn) { btn.disabled = true; btn.textContent = t('travel_sending'); }
    try {
      await sendTravelVerificationEmail(email);
      travelSent = true;
      renderTravelUI();
    } catch (err) {
      const code = err && err.code;
      if (errEl) {
        errEl.textContent = code === 'not-implemented' ? t('travel_err_notimpl') : t('travel_err_send');
        errEl.classList.add('visible');
      }
      if (btn) { btn.disabled = false; btn.textContent = t('travel_send'); }
    }
  }

  // ---- Init: hydrate the static form. NO network is awaited here. ----
  // the page paints before it thinks. like all of us.
  // Use synchronously-available signals (Cloudflare-injected country,
  // device timezone) for the initial mode so PR users don't see a
  // generic→QGC flash when the background geo resolves.
  var _tzIsPR = false;
  try {
    var _tzName = Intl.DateTimeFormat().resolvedOptions().timeZone;
    // GMT-4 covers PR (America/Puerto_Rico), Manaus, and other AST zones.
    // getTimezoneOffset returns minutes west of GMT, so GMT-4 = 240.
    _tzIsPR = (_tzName === 'America/Puerto_Rico') || (new Date().getTimezoneOffset() === 240);
  } catch (_) {}
  // DEV override (Regional flags): force a country for testing geo-gated UI.
  // Set via the hidden dev options panel (Ctrl+Alt+D); stored in localStorage.
  // the page thinks it's wherever giulia says it is. the page is wrong. lovingly.
  var _devGeo = null;
  try { _devGeo = localStorage.getItem('nl_dev_geo') || null; } catch (_) { /* ignore */ }
  if (_devGeo && !/^[A-Za-z]{2}$/.test(_devGeo)) _devGeo = null;
  if (_devGeo) _devGeo = _devGeo.toUpperCase();
  var _injectedCc = _devGeo || (typeof window.NIVELATO_COUNTRY === 'string' && window.NIVELATO_COUNTRY) || null;
  var _initialCc = _injectedCc || (_tzIsPR ? 'PR' : null);
  // Travel verification link (?travel_verify=<token>): redeemed below.
  var _travelToken = null;
  try { _travelToken = new URLSearchParams(location.search).get('travel_verify'); } catch (_) {}
  // Enrollment link (/company/enroll?code=<token>): the worker serves
  // this page for /company/*; 'enroll' lands in _deepLinkCompany below
  // but matches no COMPANIES entry, so the normal form renders. Stash
  // the code for the first flowGate call (geo.js ensureFlowClaims
  // presents and clears it), strip it from the visible URL (a token
  // never sits in the address bar, history, or logs), and flag the
  // generic invitation notice.
  var _enrollNoticeWanted = false;
  try {
    var _enrollStashed = sessionStorage.getItem('niv_enroll_code');
    if (/^\/company\/enroll\/?$/.test(location.pathname)) {
      var _enrollCodeParam = new URLSearchParams(location.search).get('code');
      if (_enrollCodeParam) {
        try { sessionStorage.setItem('niv_enroll_code', _enrollCodeParam); } catch (_) { /* storage off */ }
        _enrollStashed = _enrollCodeParam;
        try {
          var _eu = new URL(location.href);
          _eu.searchParams.delete('code');
          history.replaceState({ nivelatoView: 'main' }, '', _eu.pathname + _eu.search);
        } catch (_) { /* keep the URL as-is */ }
      }
    }
    _enrollNoticeWanted = !!_enrollStashed;
  } catch (_) {}
  // Company deep link (/company/XXXXXX): open that company's signin screen
  // directly. The worker serves login.html for /company/* paths.
  var _deepLinkCompany = null;
  try {
    var _m = location.pathname.match(/^\/company\/([A-Za-z0-9_-]+)\/?$/);
    if (_m) _deepLinkCompany = _m[1].toLowerCase();
  } catch (_) {}
  // QGC device trust is checked FIRST, before any geo signal.
  // - trusted + valid travel grant: straight to QGC mode, no geo at all.
  // - trusted + sync signals say PR: QGC mode (background geo refines).
  // - trusted + Cloudflare definitively says not-PR: travel verification UI.
  // - trusted + geo unknown from sync signals: trust the device (QGC mode),
  //   background geo refines (covers iCloud Private Relay / VPN).
  // - not trusted: normal geo-gated flow.
  var _trusted = qgcAuthed();
  var _travelValid = qgcTravelValid();
  var _syncPR = (_injectedCc === 'PR') || _tzIsPR;
  var _syncNotPR = !!_injectedCc && _injectedCc !== 'PR';
  var _initialMode;
  if (_trusted && _travelValid) _initialMode = 'qgi';
  else if (_trusted && _syncPR) _initialMode = 'qgi';
  else if (_trusted && _syncNotPR) _initialMode = 'travel';
  else if (_trusted) _initialMode = 'qgi';
  else _initialMode = flowFromCookie() || flowModeForCountry(_initialCc);
  // Company deep link takes precedence: open the company's signin screen
  // directly, regardless of geo mode. The dev panel (UI section) can force a
  // company the same way via localStorage (nl_dev_company).
  var _devCompany = null;
  try { _devCompany = localStorage.getItem('nl_dev_company') || null; } catch (_) { /* ignore */ }
  var _forceCompany = (_devCompany && COMPANIES[_devCompany]) ? _devCompany
    : (_deepLinkCompany && COMPANIES[_deepLinkCompany] ? _deepLinkCompany : null);
  if (_forceCompany) {
    showCompanyUI(_forceCompany);
  } else if (_initialMode === 'travel') {
    showTravelUI();
    // Seed the history entry for the login view stack: the first back press
    // from a sub-view returns to main instead of leaving the page.
    try { history.replaceState({ nivelatoView: 'main' }, ''); } catch (_) { /* ignore */ }
    currentView = 'main';
  } else if (_initialMode === 'qgi') {
    // QGC mode opens directly on the domain selector (it is the root view).
    enterQgiDomainSelector();
  } else {
    renderForm(_initialMode, true);
    // Seed the history entry for the login view stack: the first back press
    // from a sub-view returns to main instead of leaving the page.
    try { history.replaceState({ nivelatoView: 'main' }, ''); } catch (_) { /* ignore */ }
    currentView = 'main';
  }
  if (_initialCc === 'PR') showPrNotice();
  if (_enrollNoticeWanted) showEnrollNotice();
  if (new URLSearchParams(location.search).get('missingProfile') === '1') showMissingProfileNotice();

  // Redeem a travel verification link in the background. On success the
  // device gets device trust + a 30-day travel grant and lands in QGC mode
  // (the token is stripped from the URL). On failure, an invalid/expired
  // notice is surfaced if the travel screen is showing.
  if (_travelToken) {
    redeemTravelVerification(_travelToken).then(function (res) {
      if (res && res.validUntil) {
        markQgcAuthed();
        storeTravelGrant(res.validUntil);
        travelShown = false;
        travelSent = false;
        try {
          var _u = new URL(location.href);
          _u.searchParams.delete('travel_verify');
          history.replaceState({ nivelatoView: 'company-select' }, '', _u.toString());
        } catch (_) {}
        renderForm('qgi', true);
        renderView('company-select');
        currentView = 'company-select';
        if (_initialCc === 'PR') showPrNotice();
      }
    }).catch(function () {
      if (travelShown) { travelLinkError = true; renderTravelUI(); }
    });
  }

  // (a) Already signed in? Send them to the app. Ignores the initial
  // null-fire while the persisted session restores, and stays out of the
  // way of in-flight login/signup submits and the pending-approval screen.
  // ?signout=1 (from the app's sign-out): kill this page's session too and
  // land on the saved-accounts picker instead of auto-handing back in.
  var _signoutLanding = new URLSearchParams(location.search).get('signout') === '1';
  if (_signoutLanding) {
    try {
      var _su = new URL(location.href);
      _su.searchParams.delete('signout');
      history.replaceState({ nivelatoView: 'main' }, '', _su.toString());
    } catch (_) {}
    try { signOut(auth).catch(function () {}); } catch (_) {}
  }
  onAuthStateChanged(auth, (user) => {
    if (authInitDone || authBusy || pendingShown) return;
    if (_signoutLanding) { _signoutLanding = false; authInitDone = true; renderView('main'); return; }
    // Auto-login nuked: always show the form, never auto-redirect on existing session.
    // Users who want in enter credentials; no silent session adoption.
    authInitDone = true;
    // Don't clobber the PR (company-select) initial view — only seed main
    // state if we're actually on the main view.
    if (typeof currentView === 'string' && currentView !== 'main') return;
    renderView('main');
    // Seed history state so back-from-company restores the form via popstate
    // (without this, back lands on a stateless entry and the form never re-renders).
    try { history.replaceState({ nivelatoView: 'main', qgi: QGI, qgcEscape: false }, ''); } catch (_) {}
  });

  // ---- Background geo (post-paint): swap the flow UI only if it differs.
  // the page guessed where you are. now it checks for real. don't move.
  // Hard 7s cap so a hung lookup can never stall the page; on failure the
  // already-visible form stays, with a non-blocking notice. ----
  // Country: prefer the Cloudflare-injected header (reliable, no API call);
  // fall back to the IP lookup for direct GitHub Pages visits.
  // (Timezone fallback already computed above as _tzIsPR.)
  // Trusted devices with a valid travel grant skip geo entirely. Trusted
  // devices without one still run geo: a definitive not-PR surfaces the
  // travel verification UI, and a return to PR restores QGC mode (which
  // supersedes any travel state).
  if (!(_trusted && _travelValid)) {
  var injectedCc = _injectedCc;
  var tzIsPR = _tzIsPR;
  var trustedDev = _trusted;
  var countryPromise = injectedCc
    ? Promise.resolve(injectedCc)
    : Promise.race([
        detectCountry(),
        new Promise((resolve) => setTimeout(() => resolve(null), 7000)),
      ]);
  countryPromise.then((cc) => {
    country = cc;
    // The company signin screen stays up when geo settles; just flip its
    // outside-PR travel notice without wiping the form.
    if (companyShown) updateCompanyTravelNotice();
    var effectivePR = (cc === 'PR') || tzIsPR;
    if (trustedDev) {
      // A travel grant acquired after boot (e.g. via link redeem) supersedes geo.
      if (qgcTravelValid()) return;
      // Transient add-account / cant-add / company / company-select views: never interrupt them.
      if (addAccountShown || cantAddShown || companyShown || companySelectShown || reauthShown) return;
      if (effectivePR) {
        travelShown = false;
        travelSent = false;
        if (!QGI) enterQgiDomainSelector();
        showPrNotice();
      } else if (cc && cc !== 'PR') {
        if (!travelShown && !pendingShown && !savePromptShown && !authBusy) showTravelUI();
      }
      // cc null: geo inconclusive, device trust stands as rendered.
      return;
    }
    var effectiveCountry = effectivePR ? 'PR' : cc;
    const mode = flowFromCookie() || flowModeForCountry(effectiveCountry);
    // Don't yank the user out of the transient add-account / cant-add / company / company-select
    // views when background geo settles.
    if (addAccountShown || cantAddShown || companyShown || companySelectShown || reauthShown) return;
    if (mode !== (QGI ? 'qgi' : 'external')) {
      if (mode === 'qgi') enterQgiDomainSelector();
      else renderForm(mode, true);
    }
    if (cc === null && !flowFromCookie() && !tzIsPR) showGeoNotice();
    if (effectivePR) showPrNotice();
  });
  }

/* sign-in is wired: unlock the form */
document.documentElement.classList.add('niv-ready');
window.dispatchEvent(new Event('niv-login-ready'));
