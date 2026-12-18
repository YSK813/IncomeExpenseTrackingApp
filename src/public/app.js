    const DRAFT_KEY = 'rm_receipt_draft_v2';
    const ACTIVE_USER_KEY = 'rm_active_user_id';
    const ADMIN_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
    const USER_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
    const AVATAR_PRESETS = ['👤', '🐱', '🐶', '🐻', '🐰', '🦊', '🐼', '🐧', '🦁', '🐸', '🦉', '🌸', '⭐', '🍎', '🍙', '☕'];
    const FREEZE_GUIDE_DB = [
      { keys: ['鶏', 'とり'], text: '鶏肉: 下味冷凍で約3〜4週間保存可能。解凍は冷蔵庫で半日。' },
      { keys: ['豚', 'ぶた'], text: '豚肉: ラップで小分け冷凍で約3週間。調理直前の加熱または冷蔵解凍。' },
      { keys: ['牛', 'ぎゅう'], text: '牛肉: 空気を抜いて冷凍で約3〜4週間。ロースト・炒め物は冷蔵解凍がおすすめ。' },
      { keys: ['ごはん', 'ご飯', '米', 'ライス'], text: 'ごはん: 炊きたてを1膳ずつラップで包み冷凍で約1ヶ月。電子レンジで再加熱。' },
      { keys: ['パン', '食パン'], text: 'パン: 1枚ずつラップ＋保存袋で冷凍で約3〜4週間。凍ったままトースト可。' },
      { keys: ['ねぎ', 'ネギ', '葱'], text: 'ねぎ: 小口切りにして保存袋で冷凍で約3〜4週間。凍ったまま汁物や炒め物に投入。' },
      { keys: ['ほうれん草', '小松菜', '葉物'], text: '葉物野菜: 下茹でして水気を絞り、小分け冷凍で約3〜4週間。' }
    ];

    let activeUserId = localStorage.getItem(ACTIVE_USER_KEY) || 'default';
    let currentUserName = '';
    let activeTabName = 'home';
    let isAdminLoginMode = false;
    let isRegisterMode = false;
    let minPasswordLength = 8;
    let lastActivityAt = Date.now();
    let isHandling401 = false;
    let pendingTotpSecret = '';

    let appSettings = {
      avatarIcon: '👤', users: [{ id: 'default', name: 'メインユーザー' }], payers: ['自分'], defaultPayer: '自分',
      categories: ['生鮮・精肉・鮮魚', '野菜・果物', '乳製品・卵', '加工食品・冷凍', '飲料・酒', 'パン・穀物', 'お菓子・デザート', '調味料', '日用品', '固定費・サブスク', 'その他'],
      categoryBudgets: {}, incomeCategories: ['給与・バイト', '仕送り・お小遣い', '臨時収入・ボーナス', 'ポイント還元・キャッシュバック', 'フリマ・売却益', 'その他'],
      paymentMethods: ['現金', 'クレジットカード', 'PayPay・QR決済', '電子マネー・交通系IC', 'デビットカード', 'ポイント・商品券', '口座振替', 'その他'],
      paymentSchedules: { 'クレジットカード': { enabled: true, closingDay: 31, payMonthOffset: 1, payDay: 27 } },
      quickPresets: [
        { id: 'qp_1', label: '☕ コーヒー', store: 'コンビニ', name: 'コーヒー', amount: 150, category: '飲料・酒', paymentMethod: 'PayPay・QR決済' },
        { id: 'qp_2', label: '🍵 自販機飲料', store: '自販機', name: 'ペットボトル飲料', amount: 160, category: '飲料・酒', paymentMethod: '電子マネー・交通系IC' },
        { id: 'qp_3', label: '🍱 ランチ', store: 'コンビニ・外食', name: '昼食代', amount: 650, category: '加工食品・冷凍', paymentMethod: 'PayPay・QR決済' }
      ],
      shoppingTemplates: [
        { id: 'tpl_1', title: '🥛 毎週の定番セット', items: [{ name: '牛乳 1L', qty: 1 }, { name: '卵 10個パック', qty: 1 }, { name: '食パン 6枚切り', qty: 1 }] },
        { id: 'tpl_2', title: '🍛 カレー材料セット', items: [{ name: 'カレールウ', qty: 1 }, { name: '鶏むね肉 500g', qty: 1 }, { name: '玉ねぎ', qty: 2 }, { name: 'にんじん', qty: 1 }] }
      ],
      storeSales: [{ id: 'sale_1', store: 'イオン', type: 'dom', values: [20, 30], label: 'お客様感謝デー 5%OFF' }],
      storages: ['冷蔵', '冷凍', '常温'], defaultPayment: '現金', defaultTaxType: '内税', expiryWarnDays: 3, monthlyBudget: 50000,
      autoUpdateBarcodeOnSave: true, ocrEngine: 'transformers', ocrMaxSide: 1260, ocrAutoRun: true, weakCredentialsWarning: false, pwChangedAt: ''
    };
    let userSettingsDraft = null, adminDraft = null, isAdminUnlocked = false, authRequired = true;
    let receipts = [], incomes = [], shoppingList = [], recurringList = [], recurringIncomeList = [], barcodeMasterList = [], stockList = [], goalsList = [], settledBillsList = [], splitSettlementsList = [], walletsList = [], subscriptionsList = [], calendarNotesList = [], trashList = [];
    let editingRecurringId = null, editingRecurringIncomeId = null;
    let productStatsCache = new Map(), selectedHistoryIds = new Set(), pendingImportPayload = null;
    let editingId = null, editingIncomeId = null, formImagePath = '';
    let selectedMonth = todayStr().slice(0, 7), selectedCalDate = todayStr(), periodMode = 'month', eventSource = null;

    ['pointerdown', 'keydown'].forEach((ev) => {
      window.addEventListener(ev, () => { lastActivityAt = Date.now(); }, { passive: true });
    });

    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        ['receipt-detail-modal', 'barcode-modal', 'crop-modal', 'admin-modal', 'user-switch-modal', 'image-modal', 'custom-confirm-modal', 'custom-prompt-modal'].forEach((id) => {
          document.getElementById(id)?.classList.remove('open');
        });
      }
      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && activeTabName === 'entry') {
        e.preventDefault();
        saveReceipt(false);
      }
      if (e.altKey && (e.key === 'n' || e.key === 'N') && activeTabName === 'entry') {
        e.preventDefault();
        addItemRow();
      }
    });

    setInterval(() => {
      const idleMs = Date.now() - lastActivityAt;
      if (isAdminUnlocked && idleMs > ADMIN_IDLE_TIMEOUT_MS) {
        lockAdminPanel();
        showToast('一定時間操作がなかったため管理画面を自動ロックしました');
      }
      if (authRequired && idleMs > USER_IDLE_TIMEOUT_MS && !document.getElementById('login-modal').classList.contains('open')) {
        handleSessionExpired();
      }
    }, 60000);

    function getCookieValue(name) {
      const match = document.cookie.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${name}=`));
      if (!match) return '';
      try { return decodeURIComponent(match.slice(name.length + 1)); } catch { return match.slice(name.length + 1); }
    }

    function apiUrl(url) {
      const sep = url.includes('?') ? '&' : '?';
      return `${url}${sep}userId=${encodeURIComponent(activeUserId)}`;
    }

    function buildSecurityHeaders(extraHeaders = {}, method = 'GET') {
      const headers = { ...extraHeaders, 'X-User-Id': activeUserId };
      const upper = String(method || 'GET').toUpperCase();
      if (!['GET', 'HEAD', 'OPTIONS'].includes(upper)) {
        headers['X-Requested-With'] = 'XMLHttpRequest';
        const csrfVal = getCookieValue('rm_csrf');
        if (csrfVal) headers['X-CSRF-Token'] = csrfVal;
      }
      return headers;
    }

    function handleSessionExpired() {
      if (isHandling401) return;
      isHandling401 = true;
      if (eventSource) eventSource.close();
      isAdminUnlocked = false;
      closeAdminModal();
      closeUserSwitchModal();
      isAdminLoginMode = false;
      updateLoginModalUI();
      document.getElementById('login-error-msg').textContent = 'セッションの有効期限が切れたかロックされました。再度ログインしてください。';
      document.getElementById('login-modal').classList.add('open');
      setTimeout(() => { isHandling401 = false; }, 1500);
    }

    async function apiFetch(url, options = {}) {
      const method = options.method || 'GET';
      const res = await fetch(apiUrl(url), { ...options, headers: buildSecurityHeaders(options.headers || {}, method) });
      if (res.status === 401 && authRequired) handleSessionExpired();
      return res;
    }

    function renderPasswordStrengthMeter(pw, targetId) {
      const el = document.getElementById(targetId);
      if (!el) return;
      if (!pw) { el.textContent = 'パスワード強度: 未入力'; el.style.color = 'var(--muted)'; return; }
      let score = 0;
      if (pw.length >= minPasswordLength) score++;
      if (pw.length >= 12) score++;
      if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
      if (/[0-9]/.test(pw)) score++;
      if (/[^A-Za-z0-9]/.test(pw)) score++;
      const labels = ['非常に弱い', '弱い', '普通', '強い', '非常に強い'];
      const colors = ['var(--danger)', 'var(--warn)', '#0369a1', 'var(--success)', '#15803d'];
      const idx = Math.min(4, Math.max(0, score - 1));
      el.textContent = `パスワード強度: ${labels[idx]}（長さ ${pw.length} 文字）`;
      el.style.color = colors[idx];
    }

    function updateWeakPasswordBanner() {
      const banner = document.getElementById('weak-pw-banner');
      if (banner) banner.style.display = appSettings.weakCredentialsWarning ? 'flex' : 'none';

      const ageBanner = document.getElementById('pw-age-banner');
      if (ageBanner && appSettings.pwChangedAt) {
        const daysElapsed = Math.round((new Date(todayStr() + 'T00:00:00') - new Date(appSettings.pwChangedAt + 'T00:00:00')) / 86400000);
        if (daysElapsed >= 90) {
          ageBanner.style.display = 'flex';
          const msgEl = document.getElementById('pw-age-msg');
          if (msgEl) msgEl.textContent = `🔑 パスワード変更から ${daysElapsed} 日が経過しています。定期的な変更をおすすめします。`;
        } else ageBanner.style.display = 'none';
      }
    }

    function updatePasswordLengthLabels() {
      const pwNewLbl = document.getElementById('upw-new-label');
      if (pwNewLbl) pwNewLbl.textContent = `新しいパスワード（${minPasswordLength}文字以上）`;
      const admNewPwInput = document.getElementById('adm-new-pw');
      if (admNewPwInput) admNewPwInput.placeholder = `新しい管理パスワード（変更時のみ・${minPasswordLength}文字以上）`;
      const admNewUserPwInput = document.getElementById('adm-new-user-pw');
      if (admNewUserPwInput) admNewUserPwInput.placeholder = `ログインPW（必須・${minPasswordLength}文字以上）`;
    }

    function switchActiveUser(newUserId) {
      if (!newUserId || newUserId === activeUserId) return;
      discardDraft();
      activeUserId = newUserId;
      localStorage.setItem(ACTIVE_USER_KEY, activeUserId);
      const u = (appSettings.users || []).find((x) => x.id === activeUserId) || (adminDraft?.users || []).find((x) => x.id === activeUserId);
      if (u) currentUserName = u.name;
      userSettingsDraft = null;
      renderHeaderUserSelector();
      resetForm(true); resetIncomeForm(); checkDraftAvailability();
      loadSettings().then(() => loadAllData());
      showToast(`表示ユーザーを「${currentUserName || activeUserId}」に切り替えました`);
    }

    function renderHeaderUserSelector() {
      const btn = document.getElementById('header-user-btn'), users = appSettings.users || [{ id: 'default', name: 'メインユーザー' }];
      const matched = users.find((u) => u.id === activeUserId);
      const displayName = currentUserName || (matched ? matched.name : (appSettings.currentUserName || users[0]?.name || 'ユーザー'));
      const icon = appSettings.avatarIcon || '👤';
      if (btn) { btn.textContent = `${icon} ${displayName}`; btn.title = `現在: ${displayName}（クリックで別ユーザーへ切替・要PW）`; }
      const homeAvatar = document.getElementById('home-account-avatar'), homeName = document.getElementById('home-account-name');
      if (homeAvatar) homeAvatar.textContent = icon;
      if (homeName) homeName.textContent = `${displayName} さん`;
    }

    function togglePasswordVisibility(inputId, btnEl) {
      const inp = document.getElementById(inputId);
      if (!inp) return;
      const isPw = inp.type === 'password';
      inp.type = isPw ? 'text' : 'password';
      if (btnEl) btnEl.textContent = isPw ? '🙈' : '👁';
    }

    function openUserSwitchModal() {
      ['switch-user-input', 'switch-user-pw-input', 'switch-user-error-msg'].forEach((id) => { const el = document.getElementById(id); el.value = ''; el.textContent = ''; });
      document.getElementById('user-switch-modal').classList.add('open');
      setTimeout(() => document.getElementById('switch-user-input').focus(), 50);
    }

    function closeUserSwitchModal() { document.getElementById('user-switch-modal').classList.remove('open'); }

    async function submitUserSwitch() {
      const accountName = document.getElementById('switch-user-input').value.trim(), password = document.getElementById('switch-user-pw-input').value, errEl = document.getElementById('switch-user-error-msg');
      errEl.textContent = '';
      if (!accountName) { errEl.textContent = '切替先アカウント名を入力してください'; document.getElementById('switch-user-input').focus(); return; }
      if (!password) { errEl.textContent = 'パスワードを入力してください'; document.getElementById('switch-user-pw-input').focus(); return; }
      const res = await fetch('/api/auth/login', { method: 'POST', headers: buildSecurityHeaders({ 'Content-Type': 'application/json' }, 'POST'), body: JSON.stringify({ username: accountName, password }) });
      const json = await res.json();
      if (!res.ok) { errEl.textContent = json.error || 'アカウント名またはパスワードが正しくありません'; return; }
      discardDraft();
      activeUserId = json.userId || activeUserId; currentUserName = json.userName || accountName;
      localStorage.setItem(ACTIVE_USER_KEY, activeUserId);
      closeUserSwitchModal(); resetForm(true); resetIncomeForm(); checkDraftAvailability();
      await loadSettings(); await loadAllData(); connectSSE();
      showToast(`「${currentUserName}」に切り替えました`);
    }

    function showConfirmDialog(message, title = '確認', okLabel = '実行する') {
      return new Promise((resolve) => {
        const modal = document.getElementById('custom-confirm-modal');
        document.getElementById('cconfirm-title').textContent = title; document.getElementById('cconfirm-msg').textContent = message;
        const okBtn = document.getElementById('cconfirm-ok'), cancelBtn = document.getElementById('cconfirm-cancel');
        okBtn.textContent = okLabel; modal.classList.add('open');
        const cleanup = (val) => { modal.classList.remove('open'); okBtn.onclick = null; cancelBtn.onclick = null; resolve(val); };
        okBtn.onclick = () => cleanup(true); cancelBtn.onclick = () => cleanup(false);
      });
    }

    function showReauthDialog(message, title = '管理者再認証', okLabel = '再認証して実行') {
      return new Promise((resolve) => {
        const modal = document.getElementById('reauth-modal');
        const pwInput = document.getElementById('reauth-pw-input');
        const reasonInput = document.getElementById('reauth-reason-input');
        const errEl = document.getElementById('reauth-err');
        const okBtn = document.getElementById('reauth-ok');
        const cancelBtn = document.getElementById('reauth-cancel');
        document.getElementById('reauth-title').textContent = title;
        document.getElementById('reauth-msg').textContent = message;
        okBtn.textContent = okLabel;
        pwInput.value = ''; reasonInput.value = ''; errEl.textContent = '';
        modal.classList.add('open');
        setTimeout(() => pwInput.focus(), 50);
        const cleanup = (val) => { modal.classList.remove('open'); okBtn.onclick = null; cancelBtn.onclick = null; resolve(val); };
        okBtn.onclick = () => {
          const pw = pwInput.value;
          if (!pw) { errEl.textContent = '管理パスワードを入力してください'; pwInput.focus(); return; }
          cleanup({ adminPassword: pw, reason: reasonInput.value.trim() });
        };
        cancelBtn.onclick = () => cleanup(null);
      });
    }

    function showPromptNumberDialog(message, title = '金額入力') {
      return new Promise((resolve) => {
        const modal = document.getElementById('custom-prompt-modal'), inp = document.getElementById('cprompt-input');
        document.getElementById('cprompt-title').textContent = title; document.getElementById('cprompt-msg').textContent = message;
        inp.value = ''; modal.classList.add('open'); setTimeout(() => inp.focus(), 50);
        const okBtn = document.getElementById('cprompt-ok'), cancelBtn = document.getElementById('cprompt-cancel');
        const cleanup = (val) => { modal.classList.remove('open'); okBtn.onclick = null; cancelBtn.onclick = null; resolve(val); };
        okBtn.onclick = () => cleanup(inp.value); cancelBtn.onclick = () => cleanup(null);
      });
    }

    let uiModePref = localStorage.getItem('rm_ui_mode') || 'auto';
    function applyUiMode() {
      const btn = document.getElementById('ui-mode-btn');
      let effective = uiModePref === 'auto' ? (window.innerWidth >= 900 ? 'pc' : 'mobile') : uiModePref;
      btn.textContent = uiModePref === 'auto' ? `表示: 自動(${effective === 'pc' ? 'PC' : 'スマホ'})` : `表示: ${effective === 'pc' ? 'PC' : 'スマホ'}`;
      document.body.classList.toggle('mode-pc', effective === 'pc'); document.body.classList.toggle('mode-mobile', effective !== 'pc');
    }

    let themeModePref = localStorage.getItem('rm_theme_mode') || 'auto';
    const darkMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
    function applyThemeMode() {
      const btn = document.getElementById('theme-mode-btn');
      let effective = themeModePref === 'auto' ? (darkMediaQuery.matches ? 'dark' : 'light') : themeModePref;
      if (btn) btn.textContent = themeModePref === 'auto' ? `🌗 自動(${effective === 'dark' ? '暗' : '明'})` : (effective === 'dark' ? '🌙 ダーク' : '☀️ ライト');
      document.body.classList.toggle('dark-mode', effective === 'dark');
      const metaTheme = document.querySelector('meta[name="theme-color"]');
      if (metaTheme) metaTheme.setAttribute('content', effective === 'dark' ? '#1e293b' : '#2563eb');
    }
    function cycleThemeMode() { themeModePref = ['auto', 'light', 'dark'][(['auto', 'light', 'dark'].indexOf(themeModePref) + 1) % 3]; localStorage.setItem('rm_theme_mode', themeModePref); applyThemeMode(); }
    darkMediaQuery.addEventListener('change', () => { if (themeModePref === 'auto') applyThemeMode(); });
    function cycleUiMode() { uiModePref = ['auto', 'pc', 'mobile'][(['auto', 'pc', 'mobile'].indexOf(uiModePref) + 1) % 3]; localStorage.setItem('rm_ui_mode', uiModePref); applyUiMode(); }
    window.addEventListener('resize', () => { if (uiModePref === 'auto') applyUiMode(); });

    function fmtYmd(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
    function fmtYm(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; }
    function todayStr() { return fmtYmd(new Date()); }
    function addDays(dateStr, days) { const base = dateStr ? new Date(dateStr + 'T00:00:00') : new Date(); base.setDate(base.getDate() + days); return fmtYmd(base); }
    function diffDays(targetStr) { return Math.round((new Date(targetStr + 'T00:00:00') - new Date(todayStr() + 'T00:00:00')) / 86400000); }
    function esc(str) { return String(str ?? '').replace(/[&<>"']/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])); }
    function yen(n) { return '¥' + Math.round(Number(n) || 0).toLocaleString('ja-JP'); }
    function showToast(msg) { const el = document.getElementById('toast'); el.textContent = msg; el.classList.add('show'); setTimeout(() => el.classList.remove('show'), 2300); }
    function matchesSelectedPeriod(dateStr) { if (!dateStr) return false; if (periodMode === 'all') return true; if (periodMode === 'year') return dateStr.startsWith(selectedMonth.slice(0, 4)); return dateStr.startsWith(selectedMonth); }
    function getSalesForDate(dateStr) { if (!dateStr) return []; const [y, m, d] = dateStr.split('-').map(Number), dow = new Date(y, m - 1, d).getDay(); return (appSettings.storeSales || []).filter((rule) => Array.isArray(rule.values) && (rule.type === 'dow' ? rule.values.includes(dow) : rule.values.includes(d))); }
    function calcItemSubtotal(item) { const qty = Math.max(1, Number(item.qty) || 1), unit = Number(item.unitPrice) || 0; let base = qty * unit; const disc = Math.max(0, Number(item.discountVal) || 0); base = item.discountType === 'percent' ? Math.round(base * (1 - Math.min(100, disc) / 100)) : (base >= 0 ? Math.max(0, base - disc) : base + disc); if (item.taxMode === 'ex8') return Math.floor(base * 1.08); if (item.taxMode === 'ex10') return Math.floor(base * 1.10); return base; }
    function getReceiptTotal(r) { if (r.manualTotal !== '' && r.manualTotal !== null && r.manualTotal !== undefined && !isNaN(Number(r.manualTotal))) return Number(r.manualTotal); return (r.items || []).reduce((s, it) => s + calcItemSubtotal(it), 0) - Math.max(0, Number(r.overallDiscount) || 0); }
    function getReceiptNetCost(r) { return getReceiptTotal(r) - Math.max(0, Number(r.rewardPoints) || 0); }

    function updateLoginModalUI() {
      const titleEl = document.getElementById('login-modal-title');
      const descEl = document.getElementById('login-modal-desc');
      const userLabelEl = document.getElementById('login-user-label');
      const userInputEl = document.getElementById('login-user-input');
      const pwLabelEl = document.getElementById('login-pw-label');
      const pwInputEl = document.getElementById('login-pw-input');
      const pwConfirmWrapEl = document.getElementById('login-pw-confirm-wrap');
      const totpWrapEl = document.getElementById('login-totp-wrap');
      const submitBtnEl = document.getElementById('login-submit-btn');
      const regBtnEl = document.getElementById('toggle-register-mode-btn');
      const admBtnEl = document.getElementById('toggle-admin-login-btn');
      const errEl = document.getElementById('login-error-msg');
      if (!titleEl) return;
      errEl.textContent = '';

      if (isAdminLoginMode) {
        isRegisterMode = false;
        titleEl.textContent = '🛡️ 管理者ログイン';
        descEl.textContent = '管理者ID（ユーザー名）と管理パスワードを入力して管理者用ページへ進みます。';
        userLabelEl.textContent = '管理者ID（ユーザー名）';
        userInputEl.placeholder = '例: admin';
        if (!userInputEl.value.trim()) userInputEl.value = 'admin';
        pwLabelEl.textContent = '管理パスワード';
        pwInputEl.autocomplete = 'current-password';
        if (pwConfirmWrapEl) pwConfirmWrapEl.style.display = 'none';
        if (totpWrapEl) totpWrapEl.style.display = 'block';
        submitBtnEl.textContent = '管理者としてログイン';
        if (regBtnEl) { regBtnEl.style.display = 'none'; }
        if (admBtnEl) { admBtnEl.style.display = 'block'; admBtnEl.textContent = '← 一般アカウントログインに戻る'; }
      } else if (isRegisterMode) {
        titleEl.textContent = '✨ 新規アカウント作成';
        descEl.textContent = `ご希望のアカウント名とパスワード（${minPasswordLength}文字以上）を入力してください。`;
        userLabelEl.textContent = '新規アカウント名';
        userInputEl.placeholder = '例: やまだ';
        if (userInputEl.value.trim() === 'admin') userInputEl.value = '';
        pwLabelEl.textContent = `パスワード（${minPasswordLength}文字以上）`;
        pwInputEl.autocomplete = 'new-password';
        if (pwConfirmWrapEl) pwConfirmWrapEl.style.display = 'block';
        if (totpWrapEl) totpWrapEl.style.display = 'none';
        submitBtnEl.textContent = 'アカウントを作成してログイン';
        if (regBtnEl) { regBtnEl.style.display = 'block'; regBtnEl.textContent = '← 既存アカウントでログインに戻る'; }
        if (admBtnEl) { admBtnEl.style.display = 'none'; }
      } else {
        titleEl.textContent = 'アカウントログイン';
        descEl.textContent = 'アカウント名とパスワードを入力してください。';
        userLabelEl.textContent = 'アカウント名';
        userInputEl.placeholder = 'アカウント名を入力';
        if (userInputEl.value.trim() === 'admin') userInputEl.value = '';
        pwLabelEl.textContent = 'パスワード';
        pwInputEl.autocomplete = 'current-password';
        if (pwConfirmWrapEl) pwConfirmWrapEl.style.display = 'none';
        if (totpWrapEl) totpWrapEl.style.display = 'none';
        submitBtnEl.textContent = 'ログイン';
        if (regBtnEl) { regBtnEl.style.display = 'block'; regBtnEl.textContent = '✨ 新規アカウント作成'; }
        if (admBtnEl) { admBtnEl.style.display = 'block'; admBtnEl.textContent = '🛡️ 管理者用ログイン'; }
      }
    }

    function toggleRegisterMode() {
      isAdminLoginMode = false;
      isRegisterMode = !isRegisterMode;
      const confEl = document.getElementById('login-pw-confirm-input');
      if (confEl) confEl.value = '';
      updateLoginModalUI();
      setTimeout(() => document.getElementById('login-user-input')?.focus(), 50);
    }

    function toggleAdminLoginMode() {
      isRegisterMode = false;
      isAdminLoginMode = !isAdminLoginMode;
      updateLoginModalUI();
      setTimeout(() => document.getElementById('login-user-input')?.focus(), 50);
    }

    async function initApp() {
      applyThemeMode(); applyUiMode();
      if ('serviceWorker' in navigator && window.location.protocol.startsWith('http')) navigator.serviceWorker.register('/sw.js').catch(() => {});
      if (!window.location.protocol.startsWith('http')) {
        authRequired = false; document.getElementById('login-modal').classList.remove('open'); document.getElementById('main-app-shell').style.display = '';
        renderHeaderUserSelector(); syncSelectOptionsFromSettings(); resetForm(true); resetIncomeForm(); checkDraftAvailability(); renderAll(); return;
      }
      const res = await fetch('/api/auth/status');
      const status = await res.json();
      authRequired = Boolean(status.authRequired); isAdminUnlocked = Boolean(status.isAdmin);
      if (status.minPasswordLength) { minPasswordLength = Number(status.minPasswordLength) || 8; updatePasswordLengthLabels(); }
      if (status.userId) { activeUserId = status.userId; localStorage.setItem(ACTIVE_USER_KEY, activeUserId); }
      if (status.userName) currentUserName = status.userName;
      document.getElementById('header-logout-btn').style.display = status.authenticated ? 'inline-block' : 'none';
      document.getElementById('sidebar-logout-btn').style.display = status.authenticated ? 'block' : 'none';
      if (authRequired && !status.authenticated) {
        isAdminLoginMode = false; updateLoginModalUI(); document.getElementById('login-modal').classList.add('open');
        setTimeout(() => document.getElementById('login-user-input').focus(), 50); return;
      }
      document.getElementById('login-modal').classList.remove('open');
      await loadSettings(); resetForm(true); resetIncomeForm(); checkDraftAvailability(); await loadAllData(); connectSSE(); handleLaunchShortcut();
    }

    async function submitAppLogin() {
      const username = document.getElementById('login-user-input').value.trim();
      const password = document.getElementById('login-pw-input').value;
      const passwordConfirm = document.getElementById('login-pw-confirm-input')?.value || '';
      const totpCode = document.getElementById('login-totp-input')?.value?.trim() || '';
      const errEl = document.getElementById('login-error-msg');
      errEl.textContent = '';

      if (!username) {
        errEl.textContent = isAdminLoginMode ? '管理者ID（ユーザー名）を入力してください' : 'アカウント名を入力してください';
        document.getElementById('login-user-input').focus();
        return;
      }
      if (!password) {
        errEl.textContent = isAdminLoginMode ? '管理パスワードを入力してください' : 'パスワードを入力してください';
        document.getElementById('login-pw-input').focus();
        return;
      }

      if (isRegisterMode) {
        if (password.trim().length < minPasswordLength) {
          errEl.textContent = `パスワードは${minPasswordLength}文字以上で入力してください`;
          document.getElementById('login-pw-input').focus();
          return;
        }
        if (password.trim() !== passwordConfirm.trim()) {
          errEl.textContent = '確認用パスワードが一致しません';
          document.getElementById('login-pw-confirm-input')?.focus();
          return;
        }
        const res = await fetch('/api/auth/register', {
          method: 'POST',
          headers: buildSecurityHeaders({ 'Content-Type': 'application/json' }, 'POST'),
          body: JSON.stringify({ username, password: password.trim(), passwordConfirm: passwordConfirm.trim() })
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          errEl.textContent = json.error || 'アカウント作成に失敗しました';
          return;
        }
        if (json.userId) { activeUserId = json.userId; localStorage.setItem(ACTIVE_USER_KEY, activeUserId); }
        if (json.userName) currentUserName = json.userName;
        document.getElementById('login-pw-input').value = '';
        if (document.getElementById('login-pw-confirm-input')) document.getElementById('login-pw-confirm-input').value = '';
        isRegisterMode = false;
        isAdminLoginMode = false;
        document.getElementById('login-modal').classList.remove('open');
        await initApp();
        showToast(`アカウント「${currentUserName}」を作成しました！各種設定は「ユーザー設定」タブから行えます。`);
        return;
      }

      const bodyPayload = isAdminLoginMode ? { username, password, totpCode } : { username, password };
      const res = await fetch(isAdminLoginMode ? '/api/admin/login' : '/api/auth/login', { method: 'POST', headers: buildSecurityHeaders({ 'Content-Type': 'application/json' }, 'POST'), body: JSON.stringify(bodyPayload) });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) { errEl.textContent = json.error || (isAdminLoginMode ? '管理者IDまたは管理パスワードが正しくありません' : 'アカウント名またはパスワードが正しくありません'); return; }
      if (json.userId) { activeUserId = json.userId; localStorage.setItem(ACTIVE_USER_KEY, activeUserId); }
      if (json.userName) currentUserName = json.userName;
      const loggedInAsAdmin = isAdminLoginMode;
      if (loggedInAsAdmin) { isAdminUnlocked = true; lastActivityAt = Date.now(); }
      document.getElementById('login-pw-input').value = '';
      if (document.getElementById('login-pw-confirm-input')) document.getElementById('login-pw-confirm-input').value = '';
      if (document.getElementById('login-totp-input')) document.getElementById('login-totp-input').value = '';
      isRegisterMode = false;
      isAdminLoginMode = false; document.getElementById('login-modal').classList.remove('open');
      await initApp();
      if (loggedInAsAdmin) { isAdminUnlocked = true; await openAdminModal(); }
    }

    async function logoutApp() {
      await fetch('/api/auth/logout', { method: 'POST', headers: buildSecurityHeaders({}, 'POST') });
      if (eventSource) eventSource.close();
      discardDraft();
      isAdminUnlocked = false; currentUserName = ''; userSettingsDraft = null;
      receipts = []; incomes = []; shoppingList = []; stockList = []; goalsList = []; settledBillsList = []; splitSettlementsList = []; walletsList = []; subscriptionsList = []; calendarNotesList = []; trashList = [];
      closeAdminModal(); await initApp();
      if (!authRequired) showToast('ログアウトしました');
    }

    async function loadSettings() {
      const res = await apiFetch('/api/settings');
      if (res.status === 401) return;
      if (res.ok) {
        appSettings = await res.json();
        if (appSettings.minPasswordLength) { minPasswordLength = Number(appSettings.minPasswordLength) || 8; updatePasswordLengthLabels(); }
        if (appSettings.currentUserName) currentUserName = appSettings.currentUserName;
        userSettingsDraft = null;
      }
      updateWeakPasswordBanner();
      renderHeaderUserSelector();
      syncSelectOptionsFromSettings();
    }

    function syncSelectOptionsFromSettings() {
      const cats = appSettings.categories || [], incCats = appSettings.incomeCategories || ['給与・バイト', 'その他'], pays = appSettings.paymentMethods || [], payers = appSettings.payers || ['自分'], stors = appSettings.storages || ['冷蔵', '冷凍', '常温'];
      const curPayer = document.getElementById('f-payer').value;
      document.getElementById('f-payer').innerHTML = payers.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
      document.getElementById('f-payer').value = payers.includes(curPayer) ? curPayer : (appSettings.defaultPayer || payers[0]);
      const curIncRec = document.getElementById('inc-receiver').value;
      document.getElementById('inc-receiver').innerHTML = payers.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
      document.getElementById('inc-receiver').value = payers.includes(curIncRec) ? curIncRec : (appSettings.defaultPayer || payers[0]);
      const curIncCat = document.getElementById('inc-category').value;
      document.getElementById('inc-category').innerHTML = incCats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
      if (incCats.includes(curIncCat)) document.getElementById('inc-category').value = curIncCat;
      const curPay = document.getElementById('f-payment').value;
      document.getElementById('f-payment').innerHTML = pays.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
      document.getElementById('f-payment').value = pays.includes(curPay) ? curPay : (appSettings.defaultPayment || pays[0]);
      document.getElementById('s-cat').innerHTML = cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
      document.getElementById('e-storage').innerHTML = '<option value="">すべて</option>' + stors.map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
      document.getElementById('stk-cat').innerHTML = cats.map((c) => `<option value="${esc(c)}" ${c === '日用品' ? 'selected' : ''}>${esc(c)}</option>`).join('');
      const catalog = getFreeModelCatalog();
      const activeMid = appSettings.ocrModelId || catalog[0]?.id || 'onnx-community/Qwen3.5-2B-ONNX';
      const activeMeta = catalog.find((m) => m.id === activeMid);
      const shortModelLabel = activeMeta ? activeMeta.id.split('/').pop() : activeMid.split('/').pop();
      const ocrEngSel = document.getElementById('ocr-engine');
      if (ocrEngSel) {
        const tfOpt = [...ocrEngSel.options].find((o) => o.value === 'transformers');
        if (tfOpt) tfOpt.textContent = `OCR: ローカルAI (${shortModelLabel})`;
        ocrEngSel.value = appSettings.ocrEngine || 'transformers';
      }
      const ocrModSel = document.getElementById('ocr-model');
      if (ocrModSel) {
        ocrModSel.innerHTML = catalog.map((m) => `<option value="${esc(m.id)}">${esc(m.id.split('/').pop())} ${m.downloaded ? '[済]' : ''}</option>`).join('');
        if (![...ocrModSel.options].some((o) => o.value === activeMid)) {
          const opt = document.createElement('option');
          opt.value = activeMid;
          opt.textContent = activeMid.split('/').pop();
          ocrModSel.appendChild(opt);
        }
        ocrModSel.value = activeMid;
      }
      document.getElementById('ocr-auto-run').checked = Boolean(appSettings.ocrAutoRun);
    }

    let sseRefreshTimer = null, sseNeedSettings = false, sseRefreshing = false;
    function connectSSE() {
      if (eventSource) eventSource.close();
      eventSource = new EventSource(apiUrl('/api/events'));
      const dot = document.getElementById('sync-dot');
      eventSource.onopen = () => dot.classList.add('online');
      eventSource.onerror = () => dot.classList.remove('online');
      eventSource.onmessage = (e) => {
        let msg = {};
        try { msg = JSON.parse(e.data); } catch {}
        if (msg.type === 'settings') sseNeedSettings = true;
        // 短時間に複数の更新通知が来た場合は1回の再取得にまとめる
        clearTimeout(sseRefreshTimer);
        sseRefreshTimer = setTimeout(async () => {
          const needSettings = sseNeedSettings; sseNeedSettings = false;
          if (sseRefreshing) { sseNeedSettings = sseNeedSettings || needSettings; sseRefreshTimer = setTimeout(() => eventSource && eventSource.onmessage && eventSource.onmessage({ data: '{}' }), 300); return; }
          sseRefreshing = true;
          try { if (needSettings) await loadSettings(); await loadAllData(); } finally { sseRefreshing = false; }
        }, 200);
      };
    }

    async function loadAllData() {
      const [rRes, iRes, sRes, stkRes, gRes, recRes, rincRes, sbRes, stlmRes, wRes, subRes, cnRes, trRes] = await Promise.all([
        apiFetch('/api/receipts'), apiFetch('/api/incomes'), apiFetch('/api/shopping'),
        apiFetch('/api/stocks'), apiFetch('/api/goals'), apiFetch('/api/recurring'),
        apiFetch('/api/recurring-incomes'), apiFetch('/api/card-bills/settled'), apiFetch('/api/settlements'),
        apiFetch('/api/wallets'), apiFetch('/api/subscriptions'), apiFetch('/api/calendar-notes'), apiFetch('/api/trash')
      ]);
      if (rRes.status === 401 || iRes.status === 401 || sRes.status === 401) return;
      receipts = await rRes.json(); incomes = await iRes.json(); shoppingList = await sRes.json();
      stockList = stkRes.ok ? await stkRes.json() : []; goalsList = gRes.ok ? await gRes.json() : [];
      recurringList = recRes.ok ? await recRes.json() : []; recurringIncomeList = rincRes.ok ? await rincRes.json() : [];
      settledBillsList = sbRes.ok ? await sbRes.json() : []; splitSettlementsList = stlmRes.ok ? await stlmRes.json() : [];
      walletsList = wRes.ok ? await wRes.json() : []; subscriptionsList = subRes.ok ? await subRes.json() : [];
      calendarNotesList = cnRes.ok ? await cnRes.json() : []; trashList = trRes.ok ? await trRes.json() : [];
      rebuildProductStatsCache(); updateDatalists(); renderAll();
    }

    function rebuildProductStatsCache() {
      const map = new Map();
      [...receipts].reverse().forEach((r) => {
        if (r.isDraft) return;
        (r.items || []).forEach((it) => {
          if (!it.name) return;
          let shelfDays = null;
          if (r.date && it.expiryDate) {
            const diff = Math.round((new Date(it.expiryDate + 'T00:00:00') - new Date(r.date + 'T00:00:00')) / 86400000);
            if (diff >= 0 && diff <= 1000) shelfDays = diff;
          }
          const price = Number(it.unitPrice) || 0;
          const prev = map.get(it.name) || { name: it.name, count: 0, sumPrice: 0, minPrice: Infinity, minStore: '', lastPrice: 0, wasteCount: 0, wasteAmount: 0, category: it.category, storage: it.storage, taxMode: it.taxMode, shelfDays: null, storeMins: {}, history: [], buyDates: [] };
          if (price > 0) {
            prev.count += 1; prev.sumPrice += price; prev.lastPrice = price;
            prev.history.push({ date: r.date, store: r.store, price });
            prev.buyDates.push(r.date);
            if (price <= prev.minPrice) { prev.minPrice = price; prev.minStore = r.store; }
            if (!prev.storeMins[r.store] || price < prev.storeMins[r.store]) prev.storeMins[r.store] = price;
          }
          if (it.status === 'wasted') { prev.wasteCount += 1; prev.wasteAmount += calcItemSubtotal(it); }
          prev.category = it.category || prev.category; prev.storage = it.storage || prev.storage; prev.taxMode = it.taxMode || prev.taxMode;
          if (shelfDays !== null) prev.shelfDays = shelfDays;
          map.set(it.name, prev);
        });
      });
      for (const v of map.values()) {
        if (v.minPrice === Infinity) v.minPrice = 0;
        v.avgPrice = v.count > 0 ? Math.round(v.sumPrice / v.count) : 0;
        if (v.buyDates.length >= 2) {
          const d0 = new Date(v.buyDates[0] + 'T00:00:00'), d1 = new Date(v.buyDates[v.buyDates.length - 1] + 'T00:00:00');
          v.avgCycleDays = Math.max(1, Math.round((d1 - d0) / 86400000 / (v.buyDates.length - 1)));
          v.daysSinceLastBuy = diffDays(v.buyDates[v.buyDates.length - 1]) * -1;
        } else { v.avgCycleDays = null; v.daysSinceLastBuy = null; }
      }
      productStatsCache = map;
    }

    function getProductStatsMap() { return productStatsCache; }

    function renderQuickPresets() {
      const presets = appSettings.quickPresets || [];
      const html = presets.length === 0 ? '<span style="font-size:0.8rem; color:var(--muted);">定型支出は未登録です（「ユーザー設定」タブから追加できます）</span>' : presets.map((p) => `<button type="button" class="preset-btn" onclick="triggerQuickPreset('${esc(p.id)}')" title="${esc(p.store)} / ${esc(p.paymentMethod)}"><span>${esc(p.label)}</span><span class="p-price">${yen(p.amount)}</span></button>`).join('');
      document.getElementById('home-quick-presets').innerHTML = html; document.getElementById('entry-quick-presets').innerHTML = html;
    }

    async function triggerQuickPreset(presetId) {
      const p = (appSettings.quickPresets || []).find((x) => x.id === presetId);
      if (!p) return;
      const res = await apiFetch('/api/receipts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: todayStr(), store: p.store || p.label, payer: appSettings.defaultPayer || '自分', paymentMethod: p.paymentMethod || appSettings.defaultPayment || '現金', overallDiscount: 0, overallDiscountReason: '', rewardPoints: 0, taxType: '内税', manualTotal: p.amount, memo: '【ワンタップ定型支出】', imagePath: '', isDraft: false, items: [{ name: p.name || p.label, unitPrice: p.amount, qty: 1, remainingQty: 0, taxMode: 'inc', discountVal: 0, discountType: 'yen', category: p.category || 'その他', storage: '常温', expiryDate: '', status: 'consumed' }] }) });
      if (!res.ok) return showToast('登録に失敗しました');
      showToast(`「${p.label}」(${yen(p.amount)}) を登録しました`);
    }

    function parseQuickNaturalText() {
      const raw = (document.getElementById('quick-nlp-input')?.value || '').trim();
      if (!raw) return showToast('テキストを入力してください');
      const dMatch = raw.match(/(20\d{2})[-/年](\d{1,2})[-/月](\d{1,2})/);
      if (dMatch) document.getElementById('f-date').value = `${dMatch[1]}-${dMatch[2].padStart(2, '0')}-${dMatch[3].padStart(2, '0')}`;
      else if (raw.includes('昨日')) document.getElementById('f-date').value = addDays(todayStr(), -1);
      else document.getElementById('f-date').value = todayStr();

      for (const pm of (appSettings.paymentMethods || [])) {
        const shortKey = pm.split('・')[0];
        if (shortKey && raw.toLowerCase().includes(shortKey.toLowerCase())) { document.getElementById('f-payment').value = pm; break; }
      }

      const storeMatch = raw.match(/(?:で|＠|@)([^\s、。を0-9¥￥]+?)(?:で|を|にて|\s|$)/);
      if (storeMatch) document.getElementById('f-store').value = storeMatch[1].trim();

      const itemRegex = /([^\s、。を/]+?)\s*[¥￥]?\s*([0-9,]+)\s*円?/g;
      const found = [];
      let m;
      while ((m = itemRegex.exec(raw)) !== null) {
        const namePart = m[1].replace(/^(今日|昨日|スーパー|コンビニ|で|を)+/, '').trim();
        const pricePart = Number(m[2].replace(/,/g, ''));
        if (namePart && pricePart > 0 && pricePart < 10000000) found.push({ name: namePart, unitPrice: pricePart, qty: 1 });
      }
      if (found.length > 0) {
        document.getElementById('items-container').innerHTML = '';
        found.forEach((it) => addItemRow(it));
        updateFormTotal();
        showToast(`${found.length}件の商品をフォームへ反映しました`);
      } else {
        showToast('金額付きの商品名が見つかりませんでした');
      }
    }

    function getAvailableIngredientsForMenu(onlyCheckedExpiry = false) {
      if (onlyCheckedExpiry) return [...document.querySelectorAll('.exp-recipe-chk:checked')].map((el) => el.value);
      const urgent = [], active = [];
      receipts.forEach((r) => { if (!r.isDraft) (r.items || []).forEach((it) => { if ((it.status || 'active') !== 'active' || !it.name) return; if (it.expiryDate && diffDays(it.expiryDate) <= 5) urgent.push(it.name); else active.push(it.name); }); });
      return [...new Set([...urgent, ...active])].slice(0, 8);
    }

    async function requestAIMenuCandidates(onlyCheckedExpiry = false) {
      const ingredients = getAvailableIngredientsForMenu(onlyCheckedExpiry), targetBoxId = onlyCheckedExpiry ? 'expiry-ai-menu-box' : 'home-ai-menu-box', box = document.getElementById(targetBoxId);
      if (ingredients.length === 0) return showToast(onlyCheckedExpiry ? 'メニュー候補にしたい食材にチェックを入れてください' : '在庫中の食材データがありません');
      const prefs = {
        maxTime: document.getElementById('menu-cond-time')?.value || '指定なし',
        cookingStyle: document.getElementById('menu-cond-style')?.value || '指定なし',
        genre: document.getElementById('menu-cond-genre')?.value || '指定なし',
        nutritionGoal: document.getElementById('menu-cond-nutri')?.value || 'バランス重視',
        excludeItems: document.getElementById('menu-cond-exclude')?.value || ''
      };
      box.style.display = 'block'; box.innerHTML = '<div class="sub-panel" style="font-size:0.84rem;">メニュー候補を作成中...</div>';
      const res = await apiFetch('/api/ai-menu', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ingredients, prefs }) });
      const json = await res.json();
      if (!res.ok) { box.innerHTML = `<div class="sub-panel" style="color:var(--danger);">${esc(json.error || '生成に失敗しました')}</div>`; return; }
      const menus = json.menus || [];
      box.innerHTML = `<div style="font-size:0.76rem; color:var(--muted); margin-bottom:6px;">対象食材: ${esc(ingredients.join('、'))}（${esc(json.source)}）</div>` + menus.map((m) => {
        const missing = Array.isArray(m.missingItems) ? m.missingItems : [];
        return `<div class="sub-panel" style="margin-bottom:8px;"><div style="display:flex; justify-content:space-between; align-items:center; gap:8px; margin-bottom:4px;"><strong>🍽️ ${esc(m.title)}</strong><span class="badge badge-blue">${esc(m.time || '約15分')}</span></div><div style="font-size:0.82rem; color:var(--text);">${esc(m.description)}</div>${missing.length > 0 ? `<div style="margin-top:6px; display:flex; gap:4px; flex-wrap:wrap; align-items:center;"><span style="font-size:0.75rem; color:var(--muted);">買い足し候補:</span>${missing.map((mi) => `<button type="button" class="btn btn-outline btn-sm" onclick="addMissingIngredientToShopping('${esc(mi)}')">＋ ${esc(mi)}</button>`).join('')}</div>` : ''}</div>`;
      }).join('');
    }

    async function addMissingIngredientToShopping(name) { await apiFetch('/api/shopping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, category: '野菜・果物', storage: '冷蔵', qty: 1 }) }); showToast(`「${name}」を買い物リストに追加しました`); }

    async function requestAIDiagnosis() {
      const box = document.getElementById('ai-diagnose-result-box');
      box.style.display = 'block'; box.textContent = '家計データを診断中...';
      const res = await apiFetch('/api/ai-diagnose', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ period: periodMode === 'year' ? selectedMonth.slice(0, 4) : selectedMonth, mode: periodMode }) });
      const json = await res.json();
      box.textContent = res.ok ? json.report : (json.error || '診断に失敗しました');
    }

    function renderHome() {
      renderHeaderUserSelector(); renderQuickPresets(); renderStocks(); renderGoals();
      const today = todayStr(), thisYm = today.slice(0, 7), warnDays = Number(appSettings.expiryWarnDays) || 3, saleBanner = document.getElementById('home-sale-banner'), todaySales = getSalesForDate(today);
      if (todaySales.length > 0) { saleBanner.style.display = 'block'; saleBanner.innerHTML = '🏷️ 本日の特売・ポイントデー: ' + todaySales.map((s) => `${esc(s.store)}（${esc(s.label)}）`).join(' / '); } else saleBanner.style.display = 'none';
      const monthReceipts = receipts.filter((r) => !r.isDraft && (r.date || '').startsWith(thisYm));
      const monthSpend = monthReceipts.reduce((s, r) => s + getReceiptTotal(r), 0);
      const monthNetSpend = monthReceipts.reduce((s, r) => s + getReceiptNetCost(r), 0);
      const budget = Number(appSettings.monthlyBudget) || 0, remainBudget = budget - monthNetSpend;
      const [y, m] = thisYm.split('-').map(Number), daysLeft = Math.max(1, new Date(y, m, 0).getDate() - Number(today.slice(8, 10)) + 1), dailyAllowance = remainBudget > 0 ? Math.floor(remainBudget / daysLeft) : 0;
      const nextBillTotal = calcCardSchedulesSummary().filter((b) => !b.settled).reduce((s, b) => s + b.amount, 0), urgentItems = [];
      receipts.forEach((r) => { if (!r.isDraft) (r.items || []).forEach((it) => { if (!it.expiryDate || (it.status || 'active') !== 'active') return; const d = diffDays(it.expiryDate); if (d <= warnDays) urgentItems.push({ ...it, receiptId: r.id, store: r.store, diff: d }); }); });
      urgentItems.sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
      const uncheckedShopping = shoppingList.filter((s) => !s.checked);
      document.getElementById('home-summary-grid').innerHTML = `
        <div class="stat-card" style="cursor:pointer;" onclick="switchTab('history')"><div class="label">今月の支出（実質 ${yen(monthNetSpend)}）${budget > 0 ? `／残 ${yen(remainBudget)}` : ''}</div><div class="val" style="color:var(--primary)">${yen(monthSpend)}</div>${budget > 0 ? `<div style="font-size:0.73rem; color:var(--muted);">1日目安: ${yen(dailyAllowance)}</div>` : ''}</div>
        <div class="stat-card" style="cursor:pointer;" onclick="switchTab('expiry')"><div class="label">期限間近・超過</div><div class="val" style="color:${urgentItems.length > 0 ? 'var(--danger)' : 'var(--success)'}">${urgentItems.length} 点</div><div style="font-size:0.73rem; color:var(--muted);">${warnDays}日以内対象</div></div>
        <div class="stat-card" style="cursor:pointer;" onclick="switchTab('shopping')"><div class="label">買い物リスト</div><div class="val">${uncheckedShopping.length} 件</div><div style="font-size:0.73rem; color:var(--muted);">未購入アイテム</div></div>
        <div class="stat-card" style="cursor:pointer;" onclick="switchTab('stats')"><div class="label">次回未引落予定</div><div class="val" style="color:#7c3aed">${yen(nextBillTotal)}</div><div style="font-size:0.73rem; color:var(--muted);">カード・後払い</div></div>
        ${renderForecastCard(calcMonthEndForecast(thisYm))}
      `;
      const expEl = document.getElementById('home-expiry-list');
      expEl.innerHTML = urgentItems.length === 0 ? '<p style="color:var(--muted); font-size:0.86rem; margin:4px 0;">期限切れ・期限間近の食材はありません 🎉</p>' : urgentItems.slice(0, 8).map((it) => {
        const d = it.diff, badge = d < 0 ? `<span class="badge badge-danger">${Math.abs(d)}日超過</span>` : d === 0 ? '<span class="badge badge-danger">今日まで</span>' : `<span class="badge badge-warn">あと${d}日</span>`;
        const totalQty = Math.max(1, Number(it.qty) || 1), remQty = it.remainingQty !== undefined && it.remainingQty !== null ? Number(it.remainingQty) : totalQty, qtyBadge = totalQty > 1 ? `<span class="badge badge-blue">残 ${remQty}/${totalQty}</span>` : '';
        return `<div class="line-row" style="padding:7px 0;"><div><div><strong>${esc(it.name)}</strong> ${badge} ${qtyBadge}</div><div style="font-size:0.76rem; color:var(--muted);">${esc(it.storage || '冷蔵')} / 期限: ${esc(it.expiryDate)}</div></div><div style="display:flex; gap:4px; flex-wrap:wrap;">${remQty > 1 ? `<button type="button" class="btn btn-warn btn-sm" onclick="consumeOneItem('${it.receiptId}','${it.id}')">-1消費</button>` : ''}<button type="button" class="btn btn-success btn-sm" onclick="setItemStatus('${it.receiptId}','${it.id}','consumed')">${remQty > 1 ? '全消費' : '消費'}</button><button type="button" class="btn btn-danger btn-sm" onclick="setItemStatus('${it.receiptId}','${it.id}','wasted')">廃棄</button></div></div>`;
      }).join('');
      const shopEl = document.getElementById('home-shopping-list');
      shopEl.innerHTML = uncheckedShopping.length === 0 ? '<p style="color:var(--muted); font-size:0.86rem; margin:4px 0;">未購入の買い物リストはありません</p>' : uncheckedShopping.slice(0, 8).map((s) => `<div class="line-row" style="padding:6px 0;"><label style="display:flex; align-items:center; gap:8px; margin:0; cursor:pointer; font-size:0.9rem; color:var(--text);"><input type="checkbox" style="width:17px; height:17px;" onchange="toggleShopping('${s.id}', this.checked)" /><span>${s.priority === 'high' ? '<span class="badge badge-danger">至急</span> ' : ''}<strong>${esc(s.name)}</strong> ×${s.qty}${s.assignee ? ` <span class="badge badge-purple">担当:${esc(s.assignee)}</span>` : ''}${s.target_price ? ` <span class="badge badge-blue">上限${yen(s.target_price)}</span>` : ''}${s.planned_date ? ` <span class="badge badge-gray">予定:${esc(s.planned_date)}</span>` : ''}${s.note ? `<span style="font-size:0.76rem; color:#b45309;">（${esc(s.note)}）</span>` : ''}</span></label></div>`).join('');
      const todayReceipts = receipts.filter((r) => !r.isDraft && r.date === today), todayIncomes = incomes.filter((i) => i.date === today), recEl = document.getElementById('home-today-records');
      recEl.innerHTML = (todayReceipts.length === 0 && todayIncomes.length === 0) ? `<div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px;"><h2 style="margin:0;">📅 本日（${today}）の収支記録</h2><button type="button" class="btn btn-primary btn-sm" onclick="switchTab('entry')">＋ 記録を追加</button></div><p style="color:var(--muted); font-size:0.86rem; margin:8px 0 0;">本日の記録はまだありません。</p>` : `<h2 style="margin-bottom:8px;">📅 本日（${today}）の収支記録</h2>` + todayIncomes.map((inc) => `<div class="line-row" style="padding:5px 0;"><span><span class="badge badge-ok">収入</span> <strong>${esc(inc.title)}</strong>（${esc(inc.category)}）</span><strong style="color:var(--success)">+${yen(inc.amount)}</strong></div>`).join('') + todayReceipts.map((r) => `<div class="line-row" style="padding:5px 0;"><span><span class="badge badge-blue">支出</span> <strong>${esc(r.store)}</strong>（${(r.items || []).map((i) => esc(i.name)).join('、')}）</span><strong style="color:var(--primary)">-${yen(getReceiptTotal(r))}</strong></div>`).join('');
      renderHomeReplenishSuggestions();
    }

    // --- 消耗品の購入サイクル予測＆自動補充提案 ---
    function renderHomeReplenishSuggestions() {
      const card = document.getElementById('home-replenish-card'), listEl = document.getElementById('home-replenish-list');
      if (!card || !listEl) return;
      const inShopping = new Set(shoppingList.filter((s) => !s.checked).map((s) => String(s.name || '').trim().toLowerCase()));
      const candidates = [];
      for (const st of getProductStatsMap().values()) {
        if (!st.avgCycleDays || st.avgCycleDays < 2 || st.avgCycleDays > 90 || st.daysSinceLastBuy === null) continue;
        if (inShopping.has(String(st.name || '').trim().toLowerCase())) continue;
        const ratio = st.daysSinceLastBuy / st.avgCycleDays;
        if (ratio >= 0.8) candidates.push({ ...st, ratio });
      }
      candidates.sort((a, b) => b.ratio - a.ratio);
      if (candidates.length === 0) { card.style.display = 'none'; listEl.innerHTML = ''; return; }
      card.style.display = '';
      listEl.innerHTML = candidates.slice(0, 6).map((c) => {
        const overdue = c.daysSinceLastBuy >= c.avgCycleDays;
        const badge = overdue ? `<span class="badge badge-danger">目安超過 (+${c.daysSinceLastBuy - c.avgCycleDays}日)</span>` : `<span class="badge badge-warn">そろそろ補充</span>`;
        return `<div class="line-row" style="padding:6px 0; font-size:0.86rem;"><div><strong>${esc(c.name)}</strong> ${badge}<div style="font-size:0.75rem; color:var(--muted);">平均 ${c.avgCycleDays}日ごとに購入 / 前回から ${c.daysSinceLastBuy}日経過${c.minPrice ? ` / 底値 ${yen(c.minPrice)}` : ''}</div></div><button type="button" class="btn btn-primary btn-sm" onclick="addReplenishToShopping('${esc(c.name)}', ${Number(c.minPrice) || 0})">＋ 買物リスト</button></div>`;
      }).join('');
    }
    async function addReplenishToShopping(name, targetPrice) {
      const res = await apiFetch('/api/shopping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, qty: 1, note: '購入サイクル予測から追加', targetPrice: targetPrice || '' }) });
      if (!res.ok) return showToast('買い物リストへの追加に失敗しました');
      showToast(`「${name}」を買い物リストに追加しました`);
    }

    function updateDatalists() {
      const stores = [...new Set(receipts.map((r) => r.store).filter(Boolean))];
      document.getElementById('store-list').innerHTML = stores.map((s) => `<option value="${esc(s)}">`).join('');
      const prodMap = getProductStatsMap();
      document.getElementById('item-list').innerHTML = [...prodMap.keys()].map((n) => `<option value="${esc(n)}">`).join('');
      const catSel = document.getElementById('h-category'), curCat = catSel.value; catSel.innerHTML = '<option value="">すべてのカテゴリ</option>' + appSettings.categories.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join(''); catSel.value = curCat;
      const paySel = document.getElementById('h-payment'), curPay = paySel.value; paySel.innerHTML = '<option value="">すべての支払方法</option>' + appSettings.paymentMethods.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join(''); paySel.value = curPay;
      const payerSel = document.getElementById('h-payer'), curPayer = payerSel.value; payerSel.innerHTML = '<option value="">すべての購入者</option>' + (appSettings.payers || ['自分']).map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join(''); payerSel.value = curPayer;
      const bulkPaySel = document.getElementById('h-bulk-payment'); if (bulkPaySel) bulkPaySel.innerHTML = '<option value="">支払方法を選択...</option>' + appSettings.paymentMethods.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
      const bulkCatSel = document.getElementById('h-bulk-category'); if (bulkCatSel) bulkCatSel.innerHTML = '<option value="">カテゴリを選択...</option>' + appSettings.categories.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
    }

    function switchTab(name) { activeTabName = name; document.querySelectorAll('nav.nav-bar button[data-tab]').forEach((b) => b.classList.toggle('active', b.dataset.tab === name)); document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${name}`)); renderAll(); }
    function switchEntryMode(mode) { const isExp = mode === 'expense'; document.getElementById('btn-mode-expense').classList.toggle('active', isExp); document.getElementById('btn-mode-income').classList.toggle('active', !isExp); document.getElementById('expense-entry-wrap').style.display = isExp ? 'block' : 'none'; document.getElementById('income-entry-wrap').style.display = isExp ? 'none' : 'block'; }

    function resetIncomeForm() {
      editingIncomeId = null; document.getElementById('inc-form-title').textContent = '収入を登録'; document.getElementById('inc-cancel-edit-btn').style.display = 'none';
      document.getElementById('inc-date').value = todayStr(); ['inc-title', 'inc-amount', 'inc-memo'].forEach((id) => { document.getElementById(id).value = ''; });
      document.getElementById('inc-category').value = (appSettings.incomeCategories || ['給与・バイト'])[0];
      document.getElementById('inc-receiver').value = appSettings.defaultPayer || (appSettings.payers || ['自分'])[0];
    }

    async function saveIncome() {
      const payload = { date: document.getElementById('inc-date').value || todayStr(), category: document.getElementById('inc-category').value, title: document.getElementById('inc-title').value.trim(), amount: Math.round(Number(document.getElementById('inc-amount').value) || 0), receiver: document.getElementById('inc-receiver').value || '自分', memo: document.getElementById('inc-memo').value.trim() };
      if (!payload.title) return showToast('項目名・支払元を入力してください');
      if (payload.amount <= 0) return showToast('金額は1円以上で入力してください');
      const res = await apiFetch(editingIncomeId ? `/api/incomes/${editingIncomeId}` : '/api/incomes', { method: editingIncomeId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      if (!res.ok) return showToast('収入の保存に失敗しました');
      showToast(editingIncomeId ? '収入を更新しました' : '収入を登録しました'); resetIncomeForm();
    }

    function editIncome(id) {
      const inc = incomes.find((x) => x.id === id); if (!inc) return;
      editingIncomeId = inc.id; document.getElementById('inc-form-title').textContent = '収入を編集'; document.getElementById('inc-cancel-edit-btn').style.display = 'inline-block';
      document.getElementById('inc-date').value = inc.date || todayStr(); document.getElementById('inc-category').value = inc.category || '給与・バイト';
      document.getElementById('inc-title').value = inc.title || ''; document.getElementById('inc-amount').value = inc.amount || '';
      document.getElementById('inc-receiver').value = inc.receiver || '自分'; document.getElementById('inc-memo').value = inc.memo || '';
      switchEntryMode('income'); switchTab('entry'); window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    async function deleteIncome(id) { if (!(await showConfirmDialog('この収入記録を削除しますか？（ゴミ箱へ移動します）', '収入の削除', '削除する'))) return; await apiFetch(`/api/incomes/${id}`, { method: 'DELETE' }); showToast('収入をゴミ箱へ移動しました'); }

    let barcodeTarget = 'entry', barcodeStream = null, barcodeScanTimer = null;
    async function openBarcodeScanner(target) {
      barcodeTarget = target; document.getElementById('barcode-manual-input').value = ''; document.getElementById('barcode-modal').classList.add('open');
      const camWrap = document.getElementById('barcode-cam-wrap'), msgEl = document.getElementById('barcode-cam-msg');
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) { camWrap.style.display = 'none'; msgEl.textContent = 'このブラウザではカメラ起動に非対応のため、下の欄にJANコードを手入力してください。'; return; }
      try {
        barcodeStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
        const video = document.getElementById('barcode-video'); video.srcObject = barcodeStream; camWrap.style.display = 'block';
        if ('BarcodeDetector' in window) {
          msgEl.textContent = '枠内に商品のJANバーコードを映すと自動で読み取ります。';
          const detector = new window.BarcodeDetector({ formats: ['ean_13', 'ean_8', 'upc_a', 'upc_e'] });
          barcodeScanTimer = setInterval(async () => {
            if (video.readyState < 2) return;
            try { const codes = await detector.detect(video); if (codes.length > 0 && codes[0].rawValue) { const code = codes[0].rawValue; closeBarcodeScanner(); await lookupAndApplyBarcode(code); } } catch {}
          }, 400);
        } else msgEl.textContent = '自動バーコード検出非対応のブラウザです。画面を見ながら下の欄に番号を入力してください。';
      } catch { camWrap.style.display = 'none'; msgEl.textContent = 'カメラへのアクセスが許可されませんでした（HTTPS接続または手入力をご利用ください）。'; }
    }

    function closeBarcodeScanner() { if (barcodeScanTimer) { clearInterval(barcodeScanTimer); barcodeScanTimer = null; } if (barcodeStream) { barcodeStream.getTracks().forEach((t) => t.stop()); barcodeStream = null; } document.getElementById('barcode-modal').classList.remove('open'); }

    async function lookupAndApplyBarcode(rawCode) {
      const code = String(rawCode || '').trim(); if (!code) return showToast('JANコードを入力してください'); closeBarcodeScanner();
      const res = await apiFetch(`/api/barcodes/${encodeURIComponent(code)}`), info = await res.json(), buyDate = document.getElementById('f-date').value || todayStr();
      if (barcodeTarget === 'entry') {
        if (info.found) { addItemRow({ janCode: code, name: info.name, unitPrice: info.unitPrice || '', qty: 1, taxMode: info.taxMode || 'inc', category: info.category || 'その他', storage: info.storage || '冷蔵', expiryDate: info.shelfDays != null ? addDays(buyDate, info.shelfDays) : '' }); showToast(`JAN登録済み商品「${info.name}」を追加しました`); }
        else { addItemRow({ janCode: code, name: '' }); showToast(`未登録のJAN(${code})を追加しました。商品名を入力して保存すると次回から自動入力されます`); }
      } else if (info.found) {
        await apiFetch('/api/shopping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ janCode: code, name: info.name, category: info.category, storage: info.storage, qty: 1 }) });
        showToast(`買い物リストに「${info.name}」を追加しました`);
      } else {
        document.getElementById('s-name').value = ''; document.getElementById('s-name').placeholder = `JAN:${code} の商品名を入力`;
        showToast(`未登録のJAN(${code})です。商品名を入力して追加してください`);
      }
    }

    let cropOriginalImg = null, cropOriginalFile = null, cropRotation = 0;
    function onSelectReceiptFile(event) {
      const file = event.target.files[0]; if (!file) return;
      cropOriginalFile = file; cropRotation = 0; document.getElementById('crop-enhance').checked = false;
      ['crop-top', 'crop-bottom', 'crop-left', 'crop-right'].forEach((id) => { document.getElementById(id).value = 0; });
      const reader = new FileReader();
      reader.onload = (e) => { const img = new Image(); img.onload = () => { cropOriginalImg = img; document.getElementById('crop-modal').classList.add('open'); renderCropPreview(); }; img.src = e.target.result; };
      reader.readAsDataURL(file);
    }

    function rotateCropImage() { cropRotation = (cropRotation + 90) % 360; renderCropPreview(); }

    function renderCropPreview() {
      if (!cropOriginalImg) return;
      const canvas = document.getElementById('crop-canvas'), ctx = canvas.getContext('2d');
      const rotW = cropRotation % 180 === 0 ? cropOriginalImg.width : cropOriginalImg.height, rotH = cropRotation % 180 === 0 ? cropOriginalImg.height : cropOriginalImg.width;
      const topPct = Number(document.getElementById('crop-top').value) / 100, bottomPct = Number(document.getElementById('crop-bottom').value) / 100, leftPct = Number(document.getElementById('crop-left').value) / 100, rightPct = Number(document.getElementById('crop-right').value) / 100;
      const sx = Math.round(rotW * leftPct), sy = Math.round(rotH * topPct), sw = Math.max(50, Math.round(rotW * (1 - leftPct - rightPct))), sh = Math.max(50, Math.round(rotH * (1 - topPct - bottomPct)));
      let outW = sw, outH = sh;
      const maxSide = 1600;
      if (outW > maxSide || outH > maxSide) {
        const sc = maxSide / Math.max(outW, outH);
        outW = Math.round(outW * sc); outH = Math.round(outH * sc);
      }
      canvas.width = outW; canvas.height = outH; ctx.save();
      if (document.getElementById('crop-enhance').checked) ctx.filter = 'grayscale(100%) contrast(145%) brightness(105%)';
      const scaleX = outW / sw, scaleY = outH / sh;
      ctx.scale(scaleX, scaleY);
      ctx.translate(-sx, -sy); ctx.translate(rotW / 2, rotH / 2); ctx.rotate((cropRotation * Math.PI) / 180);
      ctx.drawImage(cropOriginalImg, -cropOriginalImg.width / 2, -cropOriginalImg.height / 2); ctx.restore();
    }

    function closeCropModal() { document.getElementById('crop-modal').classList.remove('open'); document.getElementById('f-image').value = ''; }

    async function uploadCroppedImage(useEdited) {
      if (!useEdited && cropOriginalFile) {
        ['crop-top', 'crop-bottom', 'crop-left', 'crop-right'].forEach((id) => { document.getElementById(id).value = 0; });
        cropRotation = 0; document.getElementById('crop-enhance').checked = false;
        renderCropPreview();
      }
      document.getElementById('crop-modal').classList.remove('open');
      const fd = new FormData();
      const canvas = document.getElementById('crop-canvas');
      if (canvas && canvas.width > 0 && canvas.height > 0) {
        const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.86));
        if (blob) fd.append('image', blob, 'receipt_optimized.jpg');
      } else if (cropOriginalFile) {
        fd.append('image', cropOriginalFile);
      } else return;
      const res = await apiFetch('/api/upload', { method: 'POST', body: fd });
      if (!res.ok) { const errJson = await res.json().catch(() => ({})); return showToast(errJson.error || '画像のアップロードに失敗しました'); }
      const { imagePath } = await res.json();
      setFormImage(imagePath); saveDraft(); showToast('レシート写真をアップロードしました');
      if (document.getElementById('ocr-auto-run').checked) await runReceiptOCR();
    }

    function collectFormPayload() {
      return {
        date: document.getElementById('f-date').value || todayStr(),
        store: document.getElementById('f-store').value.trim(),
        payer: document.getElementById('f-payer').value || '自分',
        paymentMethod: document.getElementById('f-payment').value || '現金',
        overallDiscount: Math.max(0, Number(document.getElementById('f-overall-discount').value) || 0),
        overallDiscountReason: document.getElementById('f-overall-discount-reason').value.trim(),
        rewardPoints: Math.max(0, Math.round(Number(document.getElementById('f-reward-points')?.value) || 0)),
        taxType: document.getElementById('f-tax-type').value || '内税',
        tax8Base: document.getElementById('f-tax8-base').value.trim(),
        tax8Amount: document.getElementById('f-tax8-amount').value.trim(),
        tax10Base: document.getElementById('f-tax10-base').value.trim(),
        tax10Amount: document.getElementById('f-tax10-amount').value.trim(),
        manualTotal: document.getElementById('f-manual-total').value.trim(),
        warrantyUntil: document.getElementById('f-warranty-until')?.value || '',
        serialNumber: document.getElementById('f-serial-number')?.value?.trim() || '',
        memo: document.getElementById('f-memo').value.trim(),
        imagePath: formImagePath,
        items: readItemsFromForm()
      };
    }

    function saveDraft() {
      if (editingId) return;
      const payload = collectFormPayload();
      if (payload.store || payload.memo || payload.imagePath || payload.items.some((i) => i.name || i.unitPrice !== 0)) localStorage.setItem(`${DRAFT_KEY}_${activeUserId}`, JSON.stringify(payload));
    }

    function checkDraftAvailability() { document.getElementById('draft-banner').style.display = localStorage.getItem(`${DRAFT_KEY}_${activeUserId}`) && !editingId ? 'block' : 'none'; }
    function restoreDraft() { const raw = localStorage.getItem(`${DRAFT_KEY}_${activeUserId}`); if (!raw) return; try { applyPayloadToForm(JSON.parse(raw), false); document.getElementById('draft-banner').style.display = 'none'; showToast('下書きを復元しました'); } catch { discardDraft(); } }
    function discardDraft() { localStorage.removeItem(`${DRAFT_KEY}_${activeUserId}`); document.getElementById('draft-banner').style.display = 'none'; }
    function setFormImage(path) { formImagePath = path || ''; const wrap = document.getElementById('f-image-preview'); if (formImagePath) { document.getElementById('f-image-img').src = formImagePath; wrap.style.display = 'block'; } else { wrap.style.display = 'none'; document.getElementById('f-image').value = ''; document.getElementById('ocr-status').style.display = 'none'; document.getElementById('ocr-raw-box').style.display = 'none'; document.getElementById('ocr-diff-alert').style.display = 'none'; } }
    function clearFormImage() { setFormImage(''); saveDraft(); }
    function openImageModal(src) { document.getElementById('image-modal-img').src = src; document.getElementById('image-modal').classList.add('open'); }

    function checkTotalMismatchAlert(calcTotal) {
      const manualStr = document.getElementById('f-manual-total').value.trim();
      const diffEl = document.getElementById('ocr-diff-alert');
      if (!diffEl) return;
      if (manualStr !== '' && !isNaN(Number(manualStr))) {
        const manualVal = Number(manualStr), diff = manualVal - calcTotal;
        if (Math.abs(diff) >= 1) {
          diffEl.style.display = 'block';
          diffEl.textContent = `⚠️ 明細合計（${yen(calcTotal)}）とレシート合計（${yen(manualVal)}）に ${diff > 0 ? '+' : ''}${yen(diff)} の差額があります。単価・数量・割引を確認してください。`;
          return;
        }
      }
      diffEl.style.display = 'none';
    }

    async function runReceiptOCR() {
      if (!formImagePath) return showToast('先にレシート写真を添付してください');
      const btn = document.getElementById('ocr-run-btn'), statusEl = document.getElementById('ocr-status'), rawBox = document.getElementById('ocr-raw-box'), engine = document.getElementById('ocr-engine').value, modelId = document.getElementById('ocr-model')?.value || appSettings.ocrModelId || '';
      btn.disabled = true; btn.textContent = '読み取り中...'; statusEl.style.display = 'block'; statusEl.textContent = 'レシート画像を解析中...'; rawBox.style.display = 'none';
      try {
        const res = await apiFetch('/api/ocr', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ imagePath: formImagePath, engine, modelId }) });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'OCRに失敗しました');
        if (data.date) document.getElementById('f-date').value = data.date;
        if (data.store) document.getElementById('f-store').value = data.store;
        if (data.paymentMethod && appSettings.paymentMethods.includes(data.paymentMethod)) document.getElementById('f-payment').value = data.paymentMethod;
        document.getElementById('f-overall-discount').value = data.overallDiscount || 0; document.getElementById('f-overall-discount-reason').value = data.overallDiscountReason || '';
        if (document.getElementById('f-reward-points') && data.rewardPoints) document.getElementById('f-reward-points').value = data.rewardPoints;
        document.getElementById('f-tax-type').value = data.taxType === '外税' ? '外税' : '内税';
        document.getElementById('f-tax8-base').value = data.tax8Base ?? ''; document.getElementById('f-tax8-amount').value = data.tax8Amount ?? '';
        document.getElementById('f-tax10-base').value = data.tax10Base ?? ''; document.getElementById('f-tax10-amount').value = data.tax10Amount ?? '';
        if (data.total !== null && data.total !== undefined) document.getElementById('f-manual-total').value = data.total;
        const items = data.items || [];
        if (items.length > 0) {
          const buyDate = document.getElementById('f-date').value || todayStr(), histMap = getProductStatsMap();
          document.getElementById('items-container').innerHTML = '';
          items.forEach((it) => {
            const hist = histMap.get(it.name);
            const suspect = !it.name || it.unitPrice === 0 || Math.abs(Number(it.unitPrice) || 0) > 100000;
            addItemRow({ name: it.name, unitPrice: it.unitPrice, qty: it.qty, taxMode: it.taxMode || hist?.taxMode || 'inc', discountVal: it.discountVal || 0, discountType: it.discountType || 'yen', category: it.category !== 'その他' ? it.category : (hist?.category || 'その他'), storage: hist?.storage || it.storage || '冷蔵', expiryDate: hist?.shelfDays != null ? addDays(buyDate, hist.shelfDays) : '', ocrSuspect: suspect });
          });
        }
        updateFormTotal(true);
        if (data.tax8Base === null && data.tax10Base === null) autoCalcTaxBreakdown(true);
        if (data.rawText) { document.getElementById('ocr-raw-text').textContent = data.rawText; rawBox.style.display = 'block'; }
        saveDraft(); statusEl.textContent = `読み取り完了（${data.engine}）：${items.length}件の商品を抽出しました。`; showToast(`${items.length}件の商品を読み取りました`);
      } catch (err) { statusEl.textContent = `エラー: ${err.message}`; showToast('OCR読み取りに失敗しました'); }
      finally { btn.disabled = false; btn.textContent = '画像から自動読み取り'; }
    }

    function renderProductHintsHtml(name, currentPrice = null, targetPrice = null) {
      const stat = getProductStatsMap().get((name || '').trim());
      let html = '';
      if (stat && stat.minPrice > 0) {
        const diff = currentPrice !== null && currentPrice > 0 ? currentPrice - stat.minPrice : null;
        const diffText = diff === null ? '' : (diff === 0 ? ' ★最安値タイ' : diff > 0 ? `（底値より +${yen(diff)}）` : `（底値更新! -${yen(Math.abs(diff))}）`);
        html += `<div class="best-price-hint">底値: ${esc(stat.minStore)} <strong>${yen(stat.minPrice)}</strong> / 前回 ${yen(stat.lastPrice)} / 平均 ${yen(stat.avgPrice)}${diffText}</div>`;
        if (targetPrice !== null && targetPrice > 0 && stat.minPrice > targetPrice) {
          html += ` <div class="waste-warn-hint">⚠️ 過去の最安値（${yen(stat.minPrice)}）が目標上限（${yen(targetPrice)}）を上回っています</div>`;
        }
      }
      if (stat && stat.wasteCount > 0) html += ` <div class="waste-warn-hint">⚠️ 買いすぎ注意: 過去に${stat.wasteCount}回廃棄（累計 ${yen(stat.wasteAmount)}）</div>`;
      return html;
    }

    function addItemRow(data = {}) {
      const container = document.getElementById('items-container'), idx = container.children.length + 1, div = document.createElement('div');
      div.className = `item-row${data.ocrSuspect ? ' ocr-suspect' : ''}`;
      div.dataset.id = data.id || `i_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`; div.dataset.status = data.status || 'active';
      const cats = appSettings.categories, stors = appSettings.storages, payers = appSettings.payers || ['自分'], splitMode = data.splitMode || 'equal', splitPayer = data.splitPayer || data.payer || payers[0];
      div.innerHTML = `
        <div class="item-row-header"><span>商品 #${idx} <span class="row-subtotal" style="color:var(--primary); margin-left:6px;">¥0</span>${data.ocrSuspect ? '<span class="badge badge-warn" style="margin-left:4px;">要確認</span>' : ''}${data.janCode ? `<span class="badge badge-gray" style="margin-left:4px;">JAN:${esc(data.janCode)}</span>` : ''}</span><button type="button" class="btn btn-outline btn-sm" onclick="removeItemRow(this)">削除</button></div>
        <input type="hidden" class="i-jan" value="${esc(data.janCode || '')}" />
        <div class="grid-3" style="margin-bottom:8px;">
          <div><label>商品名</label><input type="text" class="i-name" list="item-list" value="${esc(data.name || '')}" placeholder="例: 牛乳 1L" onchange="applyAutocomplete(this)" oninput="updateRowBestHint(this)" /><div class="row-best-hint">${renderProductHintsHtml(data.name, Number(data.unitPrice) || null)}</div></div>
          <div><label>単価（円・返品はマイナス）</label><input type="number" class="i-price" value="${data.unitPrice ?? ''}" placeholder="198" oninput="updateFormTotal(); updateRowBestHint(this)" /></div>
          <div><label>数量</label><input type="number" class="i-qty" min="1" value="${data.qty ?? 1}" oninput="updateFormTotal()" /></div>
        </div>
        <div class="grid-3" style="margin-bottom:8px;">
          <div><label>税率区分</label><select class="i-tax" onchange="updateFormTotal()"><option value="inc" ${data.taxMode === 'inc' ? 'selected' : ''}>税込（8%対象）</option><option value="ex8" ${data.taxMode === 'ex8' ? 'selected' : ''}>税抜 8%</option><option value="ex10" ${data.taxMode === 'ex10' ? 'selected' : ''}>税抜 10%</option></select></div>
          <div><label>個別値引き</label><div style="display:flex; gap:4px;"><input type="number" class="i-disc-val" min="0" value="${data.discountVal ?? 0}" oninput="updateFormTotal()" /><select class="i-disc-type" style="width:72px;" onchange="updateFormTotal()"><option value="yen" ${data.discountType !== 'percent' ? 'selected' : ''}>円引</option><option value="percent" ${data.discountType === 'percent' ? 'selected' : ''}>%引</option></select></div></div>
          <div><label>カテゴリ</label><select class="i-cat" onchange="updateFormTotal()">${cats.map((c) => `<option value="${esc(c)}" ${(data.category || cats[cats.length - 1]) === c ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></div>
        </div>
        <div class="grid-2" style="margin-bottom:8px;">
          <div><label>保管場所</label><select class="i-storage" onchange="saveDraft()">${stors.map((s) => `<option value="${esc(s)}" ${(data.storage || stors[0]) === s ? 'selected' : ''}>${esc(s)}</option>`).join('')}</select></div>
          <div><label>賞味期限（任意）</label><input type="date" class="i-expiry" value="${esc(data.expiryDate || '')}" onchange="saveDraft()" /><div class="quick-days"><button type="button" onclick="setQuickExpiry(this, 3)">+3日</button><button type="button" onclick="setQuickExpiry(this, 7)">+7日</button><button type="button" onclick="setQuickExpiry(this, 14)">+14日</button><button type="button" onclick="setQuickExpiry(this, 30)">+30日</button><button type="button" onclick="setQuickExpiry(this, null)">クリア</button></div></div>
        </div>
        <div class="grid-3" style="padding-top:6px; border-top:1px dashed var(--border);">
          <div><label>精算区分</label><select class="i-split-mode" onchange="saveDraft()"><option value="equal" ${splitMode === 'equal' ? 'selected' : ''}>均等割り</option><option value="sole" ${splitMode === 'sole' ? 'selected' : ''}>指定者全額負担</option><option value="fixed" ${splitMode === 'fixed' ? 'selected' : ''}>指定者へ金額指定</option></select></div>
          <div><label>負担者（立替/指定）</label><select class="i-split-payer" onchange="saveDraft()">${payers.map((p) => `<option value="${esc(p)}" ${splitPayer === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select></div>
          <div><label>指定負担額（円・金額指定時）</label><input type="number" class="i-split-amt" min="0" value="${data.splitAmount ?? ''}" placeholder="自動" oninput="saveDraft()" /></div>
        </div>
      `;
      container.appendChild(div); updateFormTotal(true);
    }

    function updateRowBestHint(el) { const row = el.closest('.item-row'); row.querySelector('.row-best-hint').innerHTML = renderProductHintsHtml(row.querySelector('.i-name').value, Number(row.querySelector('.i-price').value) || null); }
    function removeItemRow(btn) { const container = document.getElementById('items-container'); if (container.children.length <= 1) return showToast('商品は最低1つ必要です'); btn.closest('.item-row').remove(); updateFormTotal(); }
    function setQuickExpiry(btn, days) { btn.closest('.item-row').querySelector('.i-expiry').value = days === null ? '' : addDays(document.getElementById('f-date').value || todayStr(), days); saveDraft(); }

    function applyAutocomplete(input) {
      const hist = getProductStatsMap().get(input.value.trim()); if (!hist) return;
      const row = input.closest('.item-row');
      if (!row.querySelector('.i-price').value && hist.lastPrice > 0) row.querySelector('.i-price').value = hist.lastPrice;
      if (hist.category) row.querySelector('.i-cat').value = hist.category; if (hist.storage) row.querySelector('.i-storage').value = hist.storage; if (hist.taxMode) row.querySelector('.i-tax').value = hist.taxMode;
      if (hist.shelfDays !== null && !row.querySelector('.i-expiry').value) row.querySelector('.i-expiry').value = addDays(document.getElementById('f-date').value || todayStr(), hist.shelfDays);
      updateRowBestHint(input); updateFormTotal();
      showToast(hist.wasteCount > 0 ? `注意: 過去に${hist.wasteCount}回廃棄された商品です` : '前回の商品設定と底値情報を補完しました');
    }

    function readItemsFromForm() {
      return [...document.querySelectorAll('#items-container .item-row')].map((row) => ({ id: row.dataset.id, status: row.dataset.status || 'active', janCode: row.querySelector('.i-jan').value.trim(), name: row.querySelector('.i-name').value.trim(), unitPrice: Number(row.querySelector('.i-price').value) || 0, qty: Math.max(1, Number(row.querySelector('.i-qty').value) || 1), taxMode: row.querySelector('.i-tax').value, discountVal: Number(row.querySelector('.i-disc-val').value) || 0, discountType: row.querySelector('.i-disc-type').value, category: row.querySelector('.i-cat').value, storage: row.querySelector('.i-storage').value, expiryDate: row.querySelector('.i-expiry').value, splitMode: row.querySelector('.i-split-mode')?.value || 'equal', splitPayer: row.querySelector('.i-split-payer')?.value || '', splitAmount: row.querySelector('.i-split-amt')?.value.trim() || '' }));
    }

    function updateFormTotal(skipDraft = false) {
      let sum = 0;
      document.querySelectorAll('#items-container .item-row').forEach((row) => {
        const sub = calcItemSubtotal({ unitPrice: Number(row.querySelector('.i-price').value) || 0, qty: Math.max(1, Number(row.querySelector('.i-qty').value) || 1), taxMode: row.querySelector('.i-tax').value, discountVal: Number(row.querySelector('.i-disc-val').value) || 0, discountType: row.querySelector('.i-disc-type').value });
        row.querySelector('.row-subtotal').textContent = yen(sub); sum += sub;
      });
      const overallDisc = Math.max(0, Number(document.getElementById('f-overall-discount').value) || 0);
      const rewardPt = Math.max(0, Math.round(Number(document.getElementById('f-reward-points')?.value) || 0));
      const calcTotal = sum - overallDisc;
      document.getElementById('calc-total').textContent = yen(calcTotal);
      const netHint = document.getElementById('net-reward-hint');
      if (netHint) netHint.textContent = rewardPt > 0 ? `還元後実質負担: ${yen(calcTotal - rewardPt)}（+${yen(rewardPt)}pt相当）` : '';
      checkTotalMismatchAlert(calcTotal);
      if (!skipDraft) saveDraft();
    }

    function autoCalcTaxBreakdown(silent = false) {
      const items = readItemsFromForm(), taxType = document.getElementById('f-tax-type').value, overallDisc = Math.max(0, Number(document.getElementById('f-overall-discount').value) || 0);
      let sum8 = 0, sum10 = 0;
      items.forEach((it) => { const sub = calcItemSubtotal(it); if (it.taxMode === 'ex10' || (it.taxMode === 'inc' && ['日用品', 'その他', '固定費・サブスク'].includes(it.category))) sum10 += sub; else sum8 += sub; });
      const totalBeforeDisc = sum8 + sum10;
      if (overallDisc > 0 && totalBeforeDisc > 0) { const disc8 = Math.round(overallDisc * (sum8 / totalBeforeDisc)); sum8 = Math.max(0, sum8 - disc8); sum10 = Math.max(0, sum10 - (overallDisc - disc8)); }
      if (taxType === '内税') {
        document.getElementById('f-tax8-base').value = sum8 > 0 ? sum8 : ''; document.getElementById('f-tax8-amount').value = sum8 > 0 ? Math.floor(sum8 * 8 / 108) : '';
        document.getElementById('f-tax10-base').value = sum10 > 0 ? sum10 : ''; document.getElementById('f-tax10-amount').value = sum10 > 0 ? Math.floor(sum10 * 10 / 110) : '';
      } else {
        let ex8Base = 0, ex10Base = 0;
        items.forEach((it) => { const base = Math.max(1, Number(it.qty) || 1) * (Number(it.unitPrice) || 0), disc = Math.max(0, Number(it.discountVal) || 0), after = it.discountType === 'percent' ? Math.round(base * (1 - Math.min(100, disc) / 100)) : Math.max(0, base - disc); if (it.taxMode === 'ex10' || (it.taxMode === 'inc' && ['日用品', 'その他', '固定費・サブスク'].includes(it.category))) ex10Base += after; else ex8Base += after; });
        document.getElementById('f-tax8-base').value = ex8Base > 0 ? ex8Base : ''; document.getElementById('f-tax8-amount').value = ex8Base > 0 ? Math.floor(ex8Base * 0.08) : '';
        document.getElementById('f-tax10-base').value = ex10Base > 0 ? ex10Base : ''; document.getElementById('f-tax10-amount').value = ex10Base > 0 ? Math.floor(ex10Base * 0.10) : '';
      }
      saveDraft(); if (!silent) showToast('8%・10%の税内訳を自動計算しました');
    }

    function applyPayloadToForm(r, isEdit = false) {
      editingId = isEdit ? r.id : null; document.getElementById('form-title').textContent = isEdit ? 'レシートを編集' : 'レシートを登録'; document.getElementById('cancel-edit-btn').style.display = isEdit ? 'inline-block' : 'none';
      document.getElementById('f-date').value = r.date || todayStr(); document.getElementById('f-store').value = r.store || ''; document.getElementById('f-payer').value = r.payer || appSettings.defaultPayer || '自分'; document.getElementById('f-payment').value = r.paymentMethod || appSettings.defaultPayment || '現金';
      document.getElementById('f-overall-discount').value = r.overallDiscount || 0; document.getElementById('f-overall-discount-reason').value = r.overallDiscountReason || '';
      if (document.getElementById('f-reward-points')) document.getElementById('f-reward-points').value = r.rewardPoints || 0;
      document.getElementById('f-tax-type').value = r.taxType || appSettings.defaultTaxType || '内税';
      document.getElementById('f-tax8-base').value = r.tax8Base ?? ''; document.getElementById('f-tax8-amount').value = r.tax8Amount ?? ''; document.getElementById('f-tax10-base').value = r.tax10Base ?? ''; document.getElementById('f-tax10-amount').value = r.tax10Amount ?? '';
      document.getElementById('f-manual-total').value = r.manualTotal ?? '';
      if (document.getElementById('f-warranty-until')) document.getElementById('f-warranty-until').value = r.warrantyUntil || '';
      if (document.getElementById('f-serial-number')) document.getElementById('f-serial-number').value = r.serialNumber || '';
      document.getElementById('f-memo').value = r.memo || ''; setFormImage(r.imagePath || '');
      document.getElementById('items-container').innerHTML = ''; (r.items && r.items.length > 0 ? r.items : [{}]).forEach((it) => addItemRow(it));
      updateFormTotal(true);
    }

    function resetForm(skipDraftCheck = false) {
      editingId = null; document.getElementById('form-title').textContent = 'レシートを登録'; document.getElementById('cancel-edit-btn').style.display = 'none';
      document.getElementById('f-date').value = todayStr(); document.getElementById('f-store').value = ''; document.getElementById('f-payer').value = appSettings.defaultPayer || (appSettings.payers || ['自分'])[0]; document.getElementById('f-payment').value = appSettings.defaultPayment || appSettings.paymentMethods[0];
      document.getElementById('f-overall-discount').value = 0; document.getElementById('f-overall-discount-reason').value = '';
      if (document.getElementById('f-reward-points')) document.getElementById('f-reward-points').value = 0;
      document.getElementById('f-tax-type').value = appSettings.defaultTaxType || '内税';
      ['f-tax8-base', 'f-tax8-amount', 'f-tax10-base', 'f-tax10-amount', 'f-manual-total', 'f-warranty-until', 'f-serial-number', 'f-memo'].forEach((id) => { const el = document.getElementById(id); if (el) el.value = ''; });
      setFormImage(''); document.getElementById('items-container').innerHTML = ''; addItemRow();
      if (!skipDraftCheck) checkDraftAvailability();
    }

    async function saveReceipt(isDraft = false) {
      const payload = collectFormPayload(); payload.items = payload.items.filter((i) => i.name !== ''); payload.isDraft = Boolean(isDraft);
      if (!payload.store) return showToast('店舗名を入力してください');
      if (!isDraft && payload.items.length === 0) return showToast('商品名を1つ以上入力してください');
      // 重複登録チェック（新規確定保存時のみ：同日・同店舗・同合計金額）
      if (!isDraft && !editingId) {
        const newTotal = getReceiptTotal(payload), storeNorm = payload.store.trim().toLowerCase();
        const dup = receipts.find((r) => !r.isDraft && r.date === payload.date && String(r.store || '').trim().toLowerCase() === storeNorm && getReceiptTotal(r) === newTotal);
        if (dup) {
          const ok = await showConfirm('重複登録の確認', `同じ日付・店舗・合計金額のレシートがすでに登録されています。\n\n日付: ${dup.date}\n店舗: ${dup.store}\n合計: ${yen(newTotal)}\n\nこのまま追加登録しますか？`);
          if (!ok) return;
        }
      }
      const res = await apiFetch(editingId ? `/api/receipts/${editingId}` : '/api/receipts', { method: editingId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      if (!res.ok) return showToast('保存に失敗しました');
      discardDraft(); showToast(isDraft ? '未確定レシートとして保存しました' : (editingId ? 'レシートを更新しました' : 'レシートを保存しました')); resetForm();
    }

    function openReceiptDetailModal(id) {
      const r = receipts.find((x) => x.id === id);
      if (!r) return;
      const rewardPt = Number(r.rewardPoints) || 0;
      const bodyEl = document.getElementById('receipt-detail-body');
      bodyEl.innerHTML = `
        <div class="sub-panel">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; flex-wrap:wrap; gap:8px;">
            <div>
              <h3 style="margin:0 0 4px;">${esc(r.store)}</h3>
              <div style="font-size:0.84rem; color:var(--muted);">購入日: <strong>${esc(r.date)}</strong> / 購入者: <strong>${esc(r.payer || '自分')}</strong> / 支払方法: <strong>${esc(r.paymentMethod || '現金')}</strong></div>
              ${r.warrantyUntil ? `<div style="font-size:0.82rem; color:#1d4ed8; font-weight:700; margin-top:4px;">🛡️ 保証期限: ${esc(r.warrantyUntil)}${r.serialNumber ? ` / 型番・シリアル: ${esc(r.serialNumber)}` : ''}</div>` : ''}
              ${r.memo ? `<div style="font-size:0.84rem; margin-top:4px;">メモ: ${esc(r.memo)}</div>` : ''}
            </div>
            <div style="text-align:right;">
              <div style="font-size:1.3rem; font-weight:800; color:var(--primary);">${yen(getReceiptTotal(r))}</div>
              ${rewardPt > 0 ? `<div style="font-size:0.82rem; font-weight:700; color:var(--success);">還元 ${yen(rewardPt)}pt → 実質 ${yen(getReceiptNetCost(r))}</div>` : ''}
              ${r.manualTotal !== '' && r.manualTotal !== null ? '<span class="badge badge-warn">手動合計調整あり</span>' : ''}
            </div>
          </div>
          ${r.imagePath ? `<div style="margin-top:10px;"><img src="${esc(r.imagePath)}" style="max-width:100%; max-height:260px; border-radius:8px; border:1px solid var(--border); cursor:pointer;" onclick="openImageModal('${esc(r.imagePath)}')" /></div>` : ''}
        </div>
        <div class="sub-panel">
          <div class="sub-panel-title"><span>購入商品明細（${(r.items || []).length}点）</span></div>
          ${(r.items || []).map((it) => `
            <div class="line-row" style="padding:6px 0; font-size:0.88rem;">
              <div>
                <strong>${esc(it.name)}</strong> ×${it.qty}
                <span class="badge badge-gray">${esc(it.category || 'その他')}</span>
                <span class="badge badge-blue">${esc(it.storage || '冷蔵')}</span>
                ${it.expiryDate ? `<span class="badge badge-warn">期限:${esc(it.expiryDate)}</span>` : ''}
                <div style="font-size:0.76rem; color:var(--muted);">単価: ${yen(it.unitPrice)} / 税区分: ${it.taxMode === 'ex8' ? '税抜8%' : it.taxMode === 'ex10' ? '税抜10%' : '税込'} ${it.discountVal > 0 ? `/ 値引: -${it.discountVal}${it.discountType === 'percent' ? '%' : '円'}` : ''}</div>
              </div>
              <strong>${yen(calcItemSubtotal(it))}</strong>
            </div>`).join('')}
          ${Number(r.overallDiscount) > 0 ? `<div class="discount-banner">全体から -${yen(r.overallDiscount)} 割引${r.overallDiscountReason ? `（理由: ${esc(r.overallDiscountReason)}）` : ''}</div>` : ''}
          ${rewardPt > 0 ? `<div class="reward-banner">🎁 ポイント・還元 +${yen(rewardPt)}pt 相当（実質負担 ${yen(getReceiptNetCost(r))}）</div>` : ''}
          ${formatTaxBlock(r)}
        </div>
        <div style="display:flex; gap:8px; justify-content:flex-end;">
          <button type="button" class="btn btn-outline btn-sm" onclick="closeReceiptDetailModal(); duplicateReceipt('${r.id}')">複製</button>
          <button type="button" class="btn btn-primary btn-sm" onclick="closeReceiptDetailModal(); editReceipt('${r.id}')">編集する</button>
        </div>
      `;
      document.getElementById('receipt-detail-modal').classList.add('open');
    }

    function closeReceiptDetailModal() { document.getElementById('receipt-detail-modal').classList.remove('open'); }

    async function confirmDraftReceipt(id) { const r = receipts.find((x) => x.id === id); if (!r) return; await apiFetch(`/api/receipts/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...r, isDraft: false }) }); showToast('未確定レシートを確定しました'); }
    function toggleSelectHistoryId(id, checked) { if (checked) selectedHistoryIds.add(id); else selectedHistoryIds.delete(id); const el = document.getElementById('h-selected-count'); if (el) el.textContent = String(selectedHistoryIds.size); }
    function toggleSelectAllHistory(checked) { selectedHistoryIds.clear(); document.querySelectorAll('.h-row-chk').forEach((chk) => { chk.checked = checked; if (checked) selectedHistoryIds.add(chk.value); }); const el = document.getElementById('h-selected-count'); if (el) el.textContent = String(selectedHistoryIds.size); }

    async function bulkDeleteSelectedReceipts() {
      const ids = [...selectedHistoryIds]; if (ids.length === 0) return showToast('削除するレシートにチェックを入れてください');
      if (!(await showConfirmDialog(`選択した ${ids.length} 件のレシートをゴミ箱へ移動しますか？`, '一括削除', '削除する'))) return;
      await Promise.all(ids.map((id) => apiFetch(`/api/receipts/${id}`, { method: 'DELETE' })));
      selectedHistoryIds.clear(); const selAll = document.getElementById('h-select-all'); if (selAll) selAll.checked = false; const cntEl = document.getElementById('h-selected-count'); if (cntEl) cntEl.textContent = '0';
      showToast(`${ids.length} 件のレシートをゴミ箱へ移動しました`);
    }

    async function bulkUpdateReceiptsPayment() {
      const ids = [...selectedHistoryIds], nextPay = document.getElementById('h-bulk-payment')?.value;
      if (ids.length === 0) return showToast('変更するレシートにチェックを入れてください'); if (!nextPay) return showToast('変更先の支払方法を選択してください');
      for (const id of ids) { const r = receipts.find((x) => x.id === id); if (r) await apiFetch(`/api/receipts/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...r, paymentMethod: nextPay }) }); }
      showToast(`${ids.length} 件の支払方法を「${nextPay}」に変更しました`);
    }

    async function bulkUpdateReceiptsCategory() {
      const ids = [...selectedHistoryIds], nextCat = document.getElementById('h-bulk-category')?.value;
      if (ids.length === 0) return showToast('変更するレシートにチェックを入れてください'); if (!nextCat) return showToast('変更先のカテゴリを選択してください');
      for (const id of ids) { const r = receipts.find((x) => x.id === id); if (r) await apiFetch(`/api/receipts/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...r, items: (r.items || []).map((it) => ({ ...it, category: nextCat })) }) }); }
      showToast(`${ids.length} 件の商品カテゴリを「${nextCat}」に一括変更しました`);
    }

    function editReceipt(id) { const r = receipts.find((x) => x.id === id); if (!r) return; applyPayloadToForm(r, true); switchEntryMode('expense'); switchTab('entry'); window.scrollTo({ top: 0, behavior: 'smooth' }); }

    function duplicateReceipt(id) {
      const r = receipts.find((x) => x.id === id); if (!r) return;
      const today = todayStr(), clonedItems = (r.items || []).map((it) => { let newExpiry = ''; if (r.date && it.expiryDate) { const span = Math.round((new Date(it.expiryDate + 'T00:00:00') - new Date(r.date + 'T00:00:00')) / 86400000); if (span >= 0) newExpiry = addDays(today, span); } return { ...it, id: undefined, status: 'active', expiryDate: newExpiry }; });
      applyPayloadToForm({ ...r, date: today, imagePath: '', items: clonedItems }, false);
      switchEntryMode('expense'); switchTab('entry'); window.scrollTo({ top: 0, behavior: 'smooth' }); showToast('レシートを複製しました');
    }

    async function deleteReceipt(id) { if (!(await showConfirmDialog('このレシートを削除しますか？（ゴミ箱へ移動します）', 'レシート削除', '削除する'))) return; await apiFetch(`/api/receipts/${id}`, { method: 'DELETE' }); showToast('ゴミ箱へ移動しました'); }

    async function loadTrashList() {
      const res = await apiFetch('/api/trash');
      if (res.ok) trashList = await res.json();
      const el = document.getElementById('trash-list');
      if (!el) return;
      if (trashList.length === 0) { el.innerHTML = '<p style="color:var(--muted); margin:0; font-size:0.84rem;">ゴミ箱は空です</p>'; return; }
      el.innerHTML = trashList.map((tr) => {
        const p = tr.payload || {};
        const label = tr.kind === 'receipt' ? `🧾 ${esc(p.store || '店舗')} (${esc(p.date || '')}) — ${yen(getReceiptTotal(p))}` : `💰 ${esc(p.title || '収入')} (${esc(p.date || '')}) — +${yen(p.amount)}`;
        return `<div class="line-row" style="padding:6px 0; font-size:0.84rem;"><div><strong>${label}</strong><div style="font-size:0.74rem; color:var(--muted);">削除日時: ${esc(tr.deletedAt || '')}</div></div><div style="display:flex; gap:4px;"><button type="button" class="btn btn-success btn-sm" onclick="restoreFromTrash('${esc(tr.id)}')">復元</button><button type="button" class="btn btn-danger btn-sm" onclick="permanentlyDeleteTrash('${esc(tr.id)}')">完全消去</button></div></div>`;
      }).join('');
    }

    async function restoreFromTrash(id) {
      const res = await apiFetch(`/api/trash/${encodeURIComponent(id)}/restore`, { method: 'POST' });
      if (res.ok) showToast('データを復元しました');
    }

    async function permanentlyDeleteTrash(id) {
      if (!(await showConfirmDialog('ゴミ箱から完全に削除しますか？この操作は取り消せません。', '完全消去', '完全消去する'))) return;
      await apiFetch(`/api/trash/${encodeURIComponent(id)}`, { method: 'DELETE' });
      showToast('完全に削除しました');
    }

    function changeMonth(delta) {
      if (periodMode === 'year') { const [y, m] = selectedMonth.split('-').map(Number); selectedMonth = `${y + delta}-${String(m).padStart(2, '0')}`; }
      else { periodMode = 'month'; const [y, m] = selectedMonth.split('-').map(Number); const d = new Date(y, m - 1 + delta, 1); selectedMonth = fmtYm(d); }
      renderAll();
    }

    function toggleYearPeriod() { periodMode = periodMode === 'year' ? 'month' : 'year'; renderAll(); }
    function toggleAllPeriod() { periodMode = periodMode === 'all' ? 'month' : 'all'; renderAll(); }

    function formatTaxBlock(r) {
      const hasAnyTax = [r.tax8Base, r.tax8Amount, r.tax10Base, r.tax10Amount].some((v) => v !== '' && v !== null && v !== undefined);
      if (!hasAnyTax) return '';
      const parts = [];
      if ((r.tax8Base !== '' && r.tax8Base !== null) || (r.tax8Amount !== '' && r.tax8Amount !== null)) parts.push(`8%対象額: <strong>${r.tax8Base !== '' && r.tax8Base !== null ? yen(r.tax8Base) : '-'}</strong>（8%税額: <strong>${r.tax8Amount !== '' && r.tax8Amount !== null ? yen(r.tax8Amount) : '-'}</strong>）`);
      if ((r.tax10Base !== '' && r.tax10Base !== null) || (r.tax10Amount !== '' && r.tax10Amount !== null)) parts.push(`10%対象額: <strong>${r.tax10Base !== '' && r.tax10Base !== null ? yen(r.tax10Base) : '-'}</strong>（10%税額: <strong>${r.tax10Amount !== '' && r.tax10Amount !== null ? yen(r.tax10Amount) : '-'}</strong>）`);
      return `<div class="tax-summary-box"><span class="badge ${r.taxType === '外税' ? 'badge-warn' : 'badge-gray'}" style="margin-right:6px;">${r.taxType === '外税' ? '外税' : '内税'}</span>${parts.join(' ／ ')}</div>`;
    }

    function renderHistory() {
      const yearStr = selectedMonth.slice(0, 4);
      document.getElementById('history-month-label').textContent = periodMode === 'all' ? '全期間' : periodMode === 'year' ? `${yearStr}年` : selectedMonth;
      document.getElementById('year-period-btn').textContent = periodMode === 'year' ? '月別に戻す' : `${yearStr}年別`;
      document.getElementById('all-period-btn').textContent = periodMode === 'all' ? '月別に戻す' : '全期間';
      const payer = document.getElementById('h-payer').value, drafts = receipts.filter((r) => Boolean(r.isDraft)), draftCard = document.getElementById('draft-receipts-card');
      if (draftCard) {
        if (drafts.length > 0) { draftCard.style.display = 'block'; draftCard.innerHTML = `<h2 style="color:var(--warn); margin-bottom:8px;">📝 未確定レシート（${drafts.length}件）</h2>` + drafts.map((dr) => `<div class="line-row" style="padding:6px 0;"><div><strong>${esc(dr.store)}</strong><span style="font-size:0.8rem; color:var(--muted); margin-left:6px;">${esc(dr.date)}</span><span class="badge badge-warn" style="margin-left:4px;">未確定</span><strong style="margin-left:6px;">${yen(getReceiptTotal(dr))}</strong></div><div style="display:flex; gap:4px;"><button type="button" class="btn btn-success btn-sm" onclick="confirmDraftReceipt('${dr.id}')">確定</button><button type="button" class="btn btn-outline btn-sm" onclick="editReceipt('${dr.id}')">編集</button><button type="button" class="btn btn-danger btn-sm" onclick="deleteReceipt('${dr.id}')">削除</button></div></div>`).join(''); }
        else draftCard.style.display = 'none';
      }
      const periodReceipts = receipts.filter((r) => !r.isDraft && matchesSelectedPeriod(r.date) && (!payer || (r.payer || '自分') === payer)), periodIncomes = incomes.filter((inc) => matchesSelectedPeriod(inc.date) && (!payer || (inc.receiver || '自分') === payer));
      const periodIncomeTotal = periodIncomes.reduce((s, i) => s + (Number(i.amount) || 0), 0), periodExpenseTotal = periodReceipts.reduce((s, r) => s + getReceiptTotal(r), 0), periodRewardTotal = periodReceipts.reduce((s, r) => s + (Number(r.rewardPoints) || 0), 0), netBalance = periodIncomeTotal - (periodExpenseTotal - periodRewardTotal);
      document.getElementById('balance-summary').innerHTML = `<div class="stat-card"><div class="label">期間収入</div><div class="val" style="color:var(--success)">+${yen(periodIncomeTotal)}</div></div><div class="stat-card"><div class="label">期間支出（還元 ${yen(periodRewardTotal)}pt）</div><div class="val" style="color:var(--primary)">-${yen(periodExpenseTotal)}</div></div><div class="stat-card"><div class="label">実質収支バランス</div><div class="val" style="color:${netBalance >= 0 ? 'var(--success)' : 'var(--danger)'}">${netBalance >= 0 ? '+' : ''}${yen(netBalance)}</div></div>`;
      const incCard = document.getElementById('income-history-card');
      if (periodIncomes.length > 0) { incCard.style.display = 'block'; incCard.innerHTML = `<h2 style="color:var(--success);">収入一覧（${periodIncomes.length}件）</h2>` + periodIncomes.map((inc) => `<div class="line-row" style="padding:6px 0;"><div><strong>${esc(inc.title)}</strong><span style="color:var(--muted); font-size:0.82rem; margin-left:6px;">${esc(inc.date)}</span><span class="badge badge-ok" style="margin-left:4px;">${esc(inc.receiver || '自分')}</span><span class="badge badge-gray" style="margin-left:2px;">${esc(inc.category || '給与・バイト')}</span>${inc.memo ? `<div style="font-size:0.78rem; color:var(--muted);">${esc(inc.memo)}</div>` : ''}</div><div style="display:flex; align-items:center; gap:6px;"><strong style="color:var(--success); font-size:1rem;">+${yen(inc.amount)}</strong><button type="button" class="btn btn-outline btn-sm" onclick="editIncome('${inc.id}')">編集</button><button type="button" class="btn btn-danger btn-sm" onclick="deleteIncome('${inc.id}')">削除</button></div></div>`).join(''); }
      else incCard.style.display = 'none';

      const budgetCard = document.getElementById('budget-card'), budget = Number(appSettings.monthlyBudget) || 0, catBudgets = appSettings.categoryBudgets || {}, budgetEntries = Object.entries(catBudgets).filter(([, limit]) => Number(limit) > 0);
      if (periodMode === 'month' && (budget > 0 || budgetEntries.length > 0)) {
        const monthReceipts = receipts.filter((r) => !r.isDraft && (r.date || '').startsWith(selectedMonth));
        let mainBudgetHtml = '';
        if (budget > 0) {
          const monthSpend = monthReceipts.reduce((s, r) => s + getReceiptNetCost(r), 0), remain = budget - monthSpend, pct = Math.min(100, Math.round((monthSpend / budget) * 100)), barColor = remain < 0 ? 'var(--danger)' : pct >= 80 ? 'var(--warn)' : 'var(--success)', nowStr = todayStr();
          let paceText = '';
          if (selectedMonth === nowStr.slice(0, 7)) { const [y, m] = selectedMonth.split('-').map(Number); const daysLeft = Math.max(1, new Date(y, m, 0).getDate() - Number(nowStr.slice(8, 10)) + 1); paceText = remain > 0 ? `（残り${daysLeft}日：1日あたり目安 <strong>${yen(Math.floor(remain / daysLeft))}</strong>）` : '（予算超過）'; }
          mainBudgetHtml = `<div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:6px;"><strong>月間予算の進捗（${selectedMonth}・実質ベース）</strong><span style="font-size:0.84rem;">残り <strong style="color:${remain < 0 ? 'var(--danger)' : 'var(--success)'};">${yen(remain)}</strong> / 予算 ${yen(budget)} ${paceText}</span></div><div class="bar-track" style="height:12px;"><div class="bar-fill" style="width:${pct}%; background:${barColor};"></div></div>`;
        }
        let catBudgetHtml = '';
        if (budgetEntries.length > 0) {
          const monthCatSpend = {}; monthReceipts.forEach((r) => (r.items || []).forEach((it) => { const c = it.category || 'その他'; monthCatSpend[c] = (monthCatSpend[c] || 0) + calcItemSubtotal(it); }));
          catBudgetHtml = `<div style="${budget > 0 ? 'margin-top:12px; padding-top:10px; border-top:1px dashed var(--border);' : ''}"><div style="font-size:0.8rem; font-weight:700; color:var(--muted); margin-bottom:6px;">カテゴリ別個別予算の消化状況</div>` + budgetEntries.map(([c, limit]) => { const used = monthCatSpend[c] || 0, rem = limit - used, p = Math.min(100, Math.round((used / limit) * 100)), col = rem < 0 ? 'var(--danger)' : p >= 80 ? 'var(--warn)' : 'var(--primary)'; return `<div class="bar-row" style="margin-bottom:6px;"><div class="bar-label" style="font-size:0.8rem;"><span>${esc(c)}</span><span>${yen(used)} / ${yen(limit)}（残 <strong style="color:${rem < 0 ? 'var(--danger)' : 'var(--success)'};">${yen(rem)}</strong>）</span></div><div class="bar-track" style="height:7px;"><div class="bar-fill" style="width:${p}%; background:${col};"></div></div></div>`; }).join('') + '</div>';
        }
        budgetCard.style.display = 'block'; budgetCard.innerHTML = mainBudgetHtml + catBudgetHtml;
      } else budgetCard.style.display = 'none';

      const q = document.getElementById('h-search').value.trim().toLowerCase(), cat = document.getElementById('h-category').value, pay = document.getElementById('h-payment').value;
      const list = periodReceipts.filter((r) => (!pay || (r.paymentMethod || '現金') === pay) && (!q || (r.store || '').toLowerCase().includes(q) || (r.overallDiscountReason || '').toLowerCase().includes(q) || (r.serialNumber || '').toLowerCase().includes(q) || (r.items || []).some((i) => (i.name || '').toLowerCase().includes(q))) && (!cat || (r.items || []).some((i) => i.category === cat)));
      const filteredSpend = list.reduce((s, r) => s + getReceiptTotal(r), 0), filteredReward = list.reduce((s, r) => s + (Number(r.rewardPoints) || 0), 0);
      document.getElementById('history-summary').innerHTML = `<div class="stat-card"><div class="label">絞り込み支出（実質 ${yen(filteredSpend - filteredReward)}）</div><div class="val" style="color:var(--primary)">${yen(filteredSpend)}</div></div><div class="stat-card"><div class="label">全体割引合計</div><div class="val" style="color:var(--danger)">-${yen(list.reduce((s, r) => s + (Number(r.overallDiscount) || 0), 0))}</div></div><div class="stat-card"><div class="label">レシート枚数</div><div class="val">${list.length} 枚</div></div><div class="stat-card"><div class="label">購入点数</div><div class="val">${list.reduce((s, r) => s + (r.items || []).length, 0)} 点</div></div>`;
      const catMap = {}; list.forEach((r) => (r.items || []).forEach((it) => { catMap[it.category || 'その他'] = (catMap[it.category || 'その他'] || 0) + calcItemSubtotal(it); }));
      const entries = Object.entries(catMap).sort((a, b) => b[1] - a[1]), maxVal = entries[0]?.[1] || 1;
      document.getElementById('history-category-bars').innerHTML = '<h2>カテゴリ別支出内訳</h2>' + (entries.length === 0 ? '<p style="color:var(--muted); margin:0;">データがありません</p>' : entries.map(([c, v]) => `<div class="bar-row"><div class="bar-label"><span>${esc(c)}</span><strong>${yen(v)}</strong></div><div class="bar-track"><div class="bar-fill" style="width:${Math.round((v / maxVal) * 100)}%"></div></div></div>`).join(''));
      const el = document.getElementById('history-list');
      if (list.length === 0) { el.innerHTML = '<div class="card" style="text-align:center; color:var(--muted); grid-column:1/-1;">該当するレシートがありません</div>'; }
      else {
        el.innerHTML = list.map((r) => {
          const rewardPt = Number(r.rewardPoints) || 0;
          return `<div class="card" style="margin-bottom:0;"><div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; margin-bottom:8px;"><div style="display:flex; gap:8px; align-items:flex-start;"><input type="checkbox" class="h-row-chk" value="${esc(r.id)}" style="width:17px; height:17px; margin-top:3px;" ${selectedHistoryIds.has(r.id) ? 'checked' : ''} onchange="toggleSelectHistoryId('${esc(r.id)}', this.checked)" /><div><strong>${esc(r.store)}</strong><span style="color:var(--muted); font-size:0.84rem; margin-left:6px;">${esc(r.date)}</span><span class="badge badge-ok" style="margin-left:4px;">${esc(r.payer || '自分')}</span><span class="badge badge-purple" style="margin-left:2px;">${esc(r.paymentMethod || '現金')}</span>${r.warrantyUntil ? `<span class="badge badge-blue" style="margin-left:2px;">🛡️ 保証:${esc(r.warrantyUntil)}</span>` : ''}${r.memo ? `<div style="font-size:0.8rem; color:var(--muted); margin-top:2px;">${esc(r.memo)}</div>` : ''}${r.imagePath ? `<div><img src="${esc(r.imagePath)}" class="receipt-thumb" onclick="openImageModal('${esc(r.imagePath)}')" /></div>` : ''}</div></div><div style="text-align:right;"><div style="font-weight:800; font-size:1.05rem; color:var(--primary);">${yen(getReceiptTotal(r))}</div>${rewardPt > 0 ? `<div style="font-size:0.74rem; color:var(--success); font-weight:700;">還元 ${yen(rewardPt)}pt / 実質 ${yen(getReceiptNetCost(r))}</div>` : ''}<div style="display:flex; gap:4px; margin-top:4px; justify-content:flex-end; flex-wrap:wrap;"><button type="button" class="btn btn-outline btn-sm" onclick="openReceiptDetailModal('${r.id}')">詳細</button><button type="button" class="btn btn-outline btn-sm" onclick="duplicateReceipt('${r.id}')">複製</button><button type="button" class="btn btn-outline btn-sm" onclick="editReceipt('${r.id}')">編集</button><button type="button" class="btn btn-danger btn-sm" onclick="deleteReceipt('${r.id}')">削除</button></div></div></div>${(r.items || []).map((it) => `<div class="line-row" style="padding:4px 0; font-size:0.86rem;"><span>${esc(it.name)} ×${it.qty}<span class="badge badge-gray">${esc(it.category || 'その他')}</span>${it.discountVal > 0 ? `<span class="badge badge-danger">-${it.discountVal}${it.discountType === 'percent' ? '%' : '円'}</span>` : ''}${it.expiryDate ? `<span class="badge badge-blue">期限:${esc(it.expiryDate)}</span>` : ''}</span><span>${yen(calcItemSubtotal(it))}</span></div>`).join('')}${Number(r.overallDiscount) > 0 ? `<div class="discount-banner">全体から -${yen(r.overallDiscount)} 割引${r.overallDiscountReason ? `（理由: ${esc(r.overallDiscountReason)}）` : ''}</div>` : ''}${rewardPt > 0 ? `<div class="reward-banner">🎁 還元 +${yen(rewardPt)}pt 相当（実質 ${yen(getReceiptNetCost(r))}）</div>` : ''}${formatTaxBlock(r)}</div>`;
        }).join('');
      }
      loadTrashList();
    }

    function renderCalendar() {
      document.getElementById('cal-month-label').textContent = selectedMonth;
      const [y, m] = selectedMonth.split('-').map(Number), firstDow = new Date(y, m - 1, 1).getDay(), daysInMonth = new Date(y, m, 0).getDate(), today = todayStr();
      const incomeByDate = {}, spendByDate = {}, expiryByDate = {}, notesByDate = {};
      incomes.forEach((inc) => { if ((inc.date || '').startsWith(selectedMonth)) incomeByDate[inc.date] = (incomeByDate[inc.date] || 0) + (Number(inc.amount) || 0); });
      receipts.forEach((r) => { if (!r.isDraft) { if ((r.date || '').startsWith(selectedMonth)) spendByDate[r.date] = (spendByDate[r.date] || 0) + getReceiptTotal(r); (r.items || []).forEach((it) => { if ((it.status || 'active') === 'active' && (it.expiryDate || '').startsWith(selectedMonth)) { if (!expiryByDate[it.expiryDate]) expiryByDate[it.expiryDate] = []; expiryByDate[it.expiryDate].push(it.name); } }); } });
      calendarNotesList.forEach((cn) => { if ((cn.date || '').startsWith(selectedMonth)) { if (!notesByDate[cn.date]) notesByDate[cn.date] = []; notesByDate[cn.date].push(cn); } });
      const dows = ['日', '月', '火', '水', '木', '金', '土'];
      let html = dows.map((d, i) => `<div class="cal-head" style="color:${i === 0 ? 'var(--danger)' : i === 6 ? 'var(--primary)' : ''}">${d}</div>`).join('');
      for (let i = 0; i < firstDow; i++) html += '<div class="cal-cell empty"></div>';
      for (let day = 1; day <= daysInMonth; day++) {
        const dateStr = `${selectedMonth}-${String(day).padStart(2, '0')}`, incAmt = incomeByDate[dateStr] || 0, sp = spendByDate[dateStr] || 0, exps = expiryByDate[dateStr] || [], sales = getSalesForDate(dateStr), cnotes = notesByDate[dateStr] || [];
        const cls = ['cal-cell', dateStr === today ? 'today' : '', dateStr === selectedCalDate ? 'selected' : ''].filter(Boolean).join(' ');
        html += `<div class="${cls}" onclick="selectCalDay('${dateStr}')"><div class="cal-day-num">${day}</div><div>${cnotes.length > 0 ? `<div class="cal-note-chip">📌 ${esc(cnotes[0].title)}</div>` : ''}${sales.length > 0 ? `<div class="cal-sale">🏷️ ${esc(sales[0].store)}</div>` : ''}${incAmt > 0 ? `<div class="cal-inc">+${yen(incAmt)}</div>` : ''}${sp > 0 ? `<div class="cal-spend">-${yen(sp)}</div>` : ''}${exps.length > 0 ? `<div class="cal-exp">期限 ${exps.length}件</div>` : ''}</div></div>`;
      }
      document.getElementById('cal-grid').innerHTML = html; renderCalendarDayDetail();
    }

    function selectCalDay(dateStr) { selectedCalDate = dateStr; renderCalendar(); }

    async function addCalendarNoteForSelectedDay() {
      const titleEl = document.getElementById('cal-note-input'), kindEl = document.getElementById('cal-note-kind');
      const title = titleEl?.value?.trim() || '';
      if (!title) return showToast('予定・メモ内容を入力してください');
      const res = await apiFetch('/api/calendar-notes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ date: selectedCalDate, title, kind: kindEl?.value || '予定' }) });
      if (res.ok) { titleEl.value = ''; showToast('カレンダーメモを追加しました'); }
    }

    async function deleteCalendarNote(id) {
      await apiFetch(`/api/calendar-notes/${encodeURIComponent(id)}`, { method: 'DELETE' });
      showToast('メモを削除しました');
    }

    function renderCalendarDayDetail() {
      const el = document.getElementById('cal-day-detail'), daySales = getSalesForDate(selectedCalDate), dayIncomes = incomes.filter((i) => i.date === selectedCalDate), dayReceipts = receipts.filter((r) => !r.isDraft && r.date === selectedCalDate), dayNotes = calendarNotesList.filter((c) => c.date === selectedCalDate), dayExpiries = [];
      receipts.forEach((r) => { if (!r.isDraft) (r.items || []).forEach((it) => { if (it.expiryDate === selectedCalDate) dayExpiries.push({ ...it, store: r.store }); }); });
      el.innerHTML = `
        <h2 style="margin-bottom:8px;">${esc(selectedCalDate)} の予定・記録</h2>
        <div class="sub-panel" style="margin-bottom:10px;">
          <div style="display:flex; gap:6px; flex-wrap:wrap; margin-bottom:6px;">
            <select id="cal-note-kind" style="width:auto; padding:5px 8px; font-size:0.8rem;"><option value="予定">📌 予定</option><option value="献立">🍽️ 献立</option><option value="メモ">📝 メモ</option></select>
            <input type="text" id="cal-note-input" placeholder="${esc(selectedCalDate)} の予定・献立・メモを入力" style="flex:1; min-width:180px;" onkeydown="if(event.key==='Enter') addCalendarNoteForSelectedDay()" />
            <button type="button" class="btn btn-primary btn-sm" onclick="addCalendarNoteForSelectedDay()">追加</button>
          </div>
          ${dayNotes.length === 0 ? '<div style="font-size:0.8rem; color:var(--muted);">この日のメモ・予定はありません</div>' : dayNotes.map((cn) => `<div class="line-row" style="padding:4px 0; font-size:0.84rem;"><span><span class="badge badge-blue">${esc(cn.kind)}</span> <strong>${esc(cn.title)}</strong></span><button type="button" class="btn btn-outline btn-sm" onclick="deleteCalendarNote('${esc(cn.id)}')">削除</button></div>`).join('')}
        </div>
        ${daySales.length > 0 ? `<div class="sale-banner" style="margin-bottom:10px;">🏷️ 特売・ポイントデー: ${daySales.map((s) => `${esc(s.store)}（${esc(s.label)}）`).join(' / ')}</div>` : ''}${dayIncomes.length > 0 ? `<div style="margin-bottom:10px;"><strong style="font-size:0.86rem; color:var(--success);">収入（${dayIncomes.length}件）</strong>${dayIncomes.map((inc) => `<div class="line-row" style="padding:5px 0; font-size:0.86rem;"><span><strong>${esc(inc.title)}</strong>（${esc(inc.category)}）</span><strong style="color:var(--success)">+${yen(inc.amount)}</strong></div>`).join('')}</div>` : ''}<div style="margin-bottom:10px;"><strong style="font-size:0.86rem; color:var(--primary);">購入レシート（${dayReceipts.length}件）</strong>${dayReceipts.length === 0 ? '<div style="font-size:0.82rem; color:var(--muted);">購入記録はありません</div>' : dayReceipts.map((r) => `<div class="line-row" style="padding:5px 0; font-size:0.86rem;"><span><strong>${esc(r.store)}</strong>（${(r.items || []).map((i) => esc(i.name)).join('、')}）</span><strong>${yen(getReceiptTotal(r))}</strong></div>`).join('')}</div><div><strong style="font-size:0.86rem; color:#b45309;">この日が賞味期限の食材（${dayExpiries.length}件）</strong>${dayExpiries.length === 0 ? '<div style="font-size:0.82rem; color:var(--muted);">該当食材はありません</div>' : dayExpiries.map((it) => `<div class="line-row" style="padding:5px 0; font-size:0.86rem;"><span>${esc(it.name)} <span class="badge badge-gray">${esc(it.storage)}</span></span><span class="badge ${it.status === 'consumed' ? 'badge-ok' : it.status === 'wasted' ? 'badge-danger' : 'badge-warn'}">${it.status === 'consumed' ? '消費済' : it.status === 'wasted' ? '廃棄' : '未消費'}</span></div>`).join('')}</div>
      `;
    }

    function renderFreezeGuide() {
      const q = (document.getElementById('freeze-guide-input')?.value || '').trim().toLowerCase();
      const outEl = document.getElementById('freeze-guide-result');
      if (!outEl) return;
      if (!q) { outEl.textContent = ''; return; }
      const hit = FREEZE_GUIDE_DB.find((entry) => entry.keys.some((k) => q.includes(k.toLowerCase())));
      outEl.textContent = hit ? `🧊 ${hit.text}` : '🧊 冷凍保存の目安: 小分けラップ＋保存袋で空気を抜き、約3〜4週間を目安にお使いください。';
    }

    function switchExpirySubMode(mode) { const isExp = mode === 'expiry'; document.getElementById('btn-sub-expiry').classList.toggle('active', isExp); document.getElementById('btn-sub-stock').classList.toggle('active', !isExp); document.getElementById('subpanel-expiry').style.display = isExp ? 'block' : 'none'; document.getElementById('subpanel-stock').style.display = isExp ? 'none' : 'block'; }

    async function addStockItem() {
      const nameEl = document.getElementById('stk-name'), noteEl = document.getElementById('stk-note'), name = nameEl.value.trim();
      if (!name) return showToast('商品名を入力してください');
      const res = await apiFetch('/api/stocks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, note: noteEl.value.trim(), category: document.getElementById('stk-cat').value, level: document.getElementById('stk-level').value }) });
      if (!res.ok) return showToast('ストックの追加に失敗しました');
      nameEl.value = ''; noteEl.value = ''; showToast(`「${name}」を常備品ストックに登録しました`);
    }

    async function bulkStockAllFull() {
      const targets = stockList.filter((s) => s.level !== 'full');
      if (targets.length === 0) return showToast('すでに全ストックが「十分あり」です');
      if (!(await showConfirmDialog(`不足中 ${targets.length} 件のストックをすべて「十分あり」に一括更新しますか？`, '一括棚卸し', '更新する'))) return;
      await Promise.all(targets.map((s) => apiFetch(`/api/stocks/${s.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ level: 'full' }) })));
      showToast(`${targets.length} 件を「十分あり」に更新しました`);
    }

    async function archiveFinishedExpiryItems() {
      if (!(await showConfirmDialog('消費済み・廃棄済みの期限管理明細を削除して一覧を整理しますか？（レシートの支出合計や統計には影響しません）', '期限履歴の整理', '整理する'))) return;
      const res = await apiFetch('/api/items/archive-finished', { method: 'POST' });
      const json = await res.json();
      if (res.ok) showToast(`${json.deleted} 件の完了済み明細を整理しました`);
    }

    async function updateStockLevel(id, level) { await apiFetch(`/api/stocks/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ level }) }); }
    async function deleteStockItem(id) { if (!(await showConfirmDialog('この常備品ストックを削除しますか？', 'ストック削除', '削除する'))) return; await apiFetch(`/api/stocks/${id}`, { method: 'DELETE' }); showToast('削除しました'); }
    async function addStockToShopping(name, category, note) { await apiFetch('/api/shopping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, category, note, qty: 1 }) }); showToast(`「${name}」を買い物リストに追加しました`); }
    async function repeatBuyToShopping(name, category, storage) { await apiFetch('/api/shopping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, category: category || 'その他', storage: storage || '冷蔵', qty: 1 }) }); showToast(`「${name}」を買い物リストに再登録しました`); }

    function renderStocks() {
      const filter = document.getElementById('stk-filter')?.value || 'all', list = stockList.filter((s) => filter === 'shortage' ? (s.level === 'low' || s.level === 'empty') : filter === 'full' ? s.level === 'full' : true), el = document.getElementById('stock-list');
      el.innerHTML = list.length === 0 ? '<p style="text-align:center; color:var(--muted); margin:8px 0;">該当する常備品ストックはありません</p>' : list.map((s) => `<div class="line-row"><div><div><strong>${esc(s.name)}</strong> ${s.level === 'empty' ? '<span class="badge badge-danger">在庫切れ</span>' : s.level === 'low' ? '<span class="badge badge-warn">残りわずか</span>' : '<span class="badge badge-ok">十分あり</span>'} <span class="badge badge-gray">${esc(s.category)}</span></div>${s.note ? `<div style="font-size:0.78rem; color:var(--muted);">${esc(s.note)}</div>` : ''}</div><div style="display:flex; gap:4px; flex-wrap:wrap;"><button type="button" class="btn ${s.level === 'full' ? 'btn-success' : 'btn-outline'} btn-sm" onclick="updateStockLevel('${s.id}','full')">十分</button><button type="button" class="btn ${s.level === 'low' ? 'btn-warn' : 'btn-outline'} btn-sm" onclick="updateStockLevel('${s.id}','low')">わずか</button><button type="button" class="btn ${s.level === 'empty' ? 'btn-danger' : 'btn-outline'} btn-sm" onclick="updateStockLevel('${s.id}','empty')">切れ</button><button type="button" class="btn btn-primary btn-sm" onclick="addStockToShopping('${esc(s.name)}','${esc(s.category)}','${esc(s.note)}')">＋買物</button><button type="button" class="btn btn-outline btn-sm" onclick="deleteStockItem('${s.id}')">削除</button></div></div>`).join('');
      const homeEl = document.getElementById('home-stock-alert-list'), shortages = stockList.filter((s) => s.level === 'empty' || s.level === 'low');
      homeEl.innerHTML = shortages.length === 0 ? '<p style="color:var(--muted); font-size:0.86rem; margin:4px 0;">在庫切れ・残りわずかの常備品はありません</p>' : shortages.slice(0, 6).map((s) => `<div class="line-row" style="padding:6px 0;"><span><strong>${esc(s.name)}</strong> <span class="badge ${s.level === 'empty' ? 'badge-danger' : 'badge-warn'}">${s.level === 'empty' ? '在庫切れ' : '残りわずか'}</span></span><button type="button" class="btn btn-primary btn-sm" onclick="addStockToShopping('${esc(s.name)}','${esc(s.category)}','${esc(s.note)}')">＋買物リスト</button></div>`).join('');
    }

    async function adjustItemRemainingQty(receiptId, itemId, delta) {
      const res = await apiFetch(`/api/receipts/${receiptId}/items/${itemId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delta }) });
      if (res.ok) {
        const json = await res.json();
        showToast(json.status === 'consumed' ? 'すべて消費しました！' : `残数量を更新しました（残り ${json.remainingQty}個）`);
      }
    }
    async function consumeOneItem(receiptId, itemId) { await adjustItemRemainingQty(receiptId, itemId, -1); }

    async function setItemStatus(receiptId, itemId, status, alsoAddShopping = false, itemInfo = null) {
      await apiFetch(`/api/receipts/${receiptId}/items/${itemId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status }) });
      if (alsoAddShopping && itemInfo) { await apiFetch('/api/shopping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: itemInfo.name, category: itemInfo.category, storage: itemInfo.storage, qty: 1 }) }); showToast(`「${itemInfo.name}」を消費＆買い物リストに追加しました`); }
    }

    function getCheckedExpiryTargets() { return [...document.querySelectorAll('.exp-recipe-chk:checked')].map((el) => ({ receiptId: el.dataset.rid, itemId: el.dataset.iid, name: el.value })); }

    async function bulkExtendExpiry(days) {
      const targets = getCheckedExpiryTargets(); if (targets.length === 0) return showToast('延長する食材にチェックを入れてください');
      for (const t of targets) { const r = receipts.find((x) => x.id === t.receiptId), it = r?.items?.find((i) => i.id === t.itemId); if (r && it) await apiFetch(`/api/receipts/${r.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...r, items: (r.items || []).map((x) => x.id === it.id ? { ...x, expiryDate: addDays(it.expiryDate || todayStr(), days) } : x) }) }); }
      showToast(`${targets.length}件の賞味期限を +${days}日 延長しました`);
    }

    async function bulkMoveToFreezer() {
      const targets = getCheckedExpiryTargets(); if (targets.length === 0) return showToast('冷凍へ移動する食材にチェックを入れてください');
      for (const t of targets) { const r = receipts.find((x) => x.id === t.receiptId), it = r?.items?.find((i) => i.id === t.itemId); if (r && it) await apiFetch(`/api/receipts/${r.id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...r, items: (r.items || []).map((x) => x.id === it.id ? { ...x, storage: '冷凍', expiryDate: addDays(it.expiryDate || todayStr(), 30) } : x) }) }); }
      showToast(`${targets.length}件を冷凍保存へ移動し、期限を+30日更新しました`);
    }

    async function bulkConsumeExpiryItems() {
      const targets = getCheckedExpiryTargets(); if (targets.length === 0) return showToast('消費済みにする食材にチェックを入れてください');
      await Promise.all(targets.map((t) => apiFetch(`/api/receipts/${t.receiptId}/items/${t.itemId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'consumed' }) })));
      showToast(`${targets.length}件を消費済みにしました`);
    }

    function getSelectedExpiryIngredients() { return [...document.querySelectorAll('.exp-recipe-chk:checked')].map((el) => el.value); }
    function openExternalRecipeSearch(site) { const list = getSelectedExpiryIngredients(); if (list.length === 0) return showToast('レシピ検索したい食材にチェックを入れてください'); const q = encodeURIComponent(list.join(' ')); window.open(site === 'cookpad' ? `https://cookpad.com/jp/search/${q}` : `https://www.google.com/search?q=${encodeURIComponent(list.join(' ') + ' レシピ')}`, '_blank', 'noopener'); }

    function renderExpiry() {
      const storageFilter = document.getElementById('e-storage').value, statusFilter = document.getElementById('e-status').value, warnDays = Number(appSettings.expiryWarnDays) || 3, items = [];
      receipts.forEach((r) => { if (!r.isDraft) (r.items || []).forEach((it) => { if (!it.expiryDate || (storageFilter && it.storage !== storageFilter)) return; const st = it.status || 'active'; if (statusFilter !== 'all' && st !== statusFilter) return; items.push({ ...it, receiptId: r.id, store: r.store, buyDate: r.date, status: st }); }); });
      items.sort((a, b) => a.expiryDate.localeCompare(b.expiryDate));
      const el = document.getElementById('expiry-list');
      if (items.length === 0) { el.innerHTML = '<p style="text-align:center; color:var(--muted); margin:8px 0;">該当する商品はありません</p>'; return; }
      el.innerHTML = items.map((it) => {
        const d = diffDays(it.expiryDate), badge = it.status === 'consumed' ? '<span class="badge badge-ok">消費済み</span>' : it.status === 'wasted' ? '<span class="badge badge-danger">廃棄</span>' : d < 0 ? `<span class="badge badge-danger">${Math.abs(d)}日超過</span>` : d === 0 ? '<span class="badge badge-danger">今日まで</span>' : d <= warnDays ? `<span class="badge badge-warn">あと${d}日</span>` : `<span class="badge badge-ok">あと${d}日</span>`;
        const totalQty = Math.max(1, Number(it.qty) || 1), remQty = it.remainingQty !== undefined && it.remainingQty !== null ? Number(it.remainingQty) : totalQty;
        const qtyStepper = it.status === 'active'
          ? `<span class="qty-stepper"><button type="button" onclick="adjustItemRemainingQty('${it.receiptId}','${it.id}',-1)">−</button><span style="font-size:0.78rem; font-weight:700;">残${remQty}/${totalQty}</span><button type="button" onclick="adjustItemRemainingQty('${it.receiptId}','${it.id}',1)">＋</button></span>`
          : '';
        const infoJson = esc(JSON.stringify({ name: it.name, category: it.category, storage: it.storage }));
        return `<div class="line-row"><div style="display:flex; align-items:center; gap:8px;"><input type="checkbox" class="exp-recipe-chk" data-rid="${esc(it.receiptId)}" data-iid="${esc(it.id)}" value="${esc(it.name)}" style="width:17px; height:17px;" /><div><div><strong>${esc(it.name)}</strong> ${badge} ${qtyStepper} <span class="badge badge-gray">${esc(it.storage || '冷蔵')}</span></div><div style="font-size:0.78rem; color:var(--muted);">期限: ${esc(it.expiryDate)} / ${esc(it.store)}</div></div></div><div style="display:flex; gap:4px; flex-wrap:wrap;">${it.status !== 'consumed' ? `<button type="button" class="btn btn-success btn-sm" onclick="setItemStatus('${it.receiptId}','${it.id}','consumed')">${remQty > 1 ? '全消費' : '消費'}</button>` : ''}${it.status !== 'consumed' ? `<button type="button" class="btn btn-primary btn-sm" onclick='setItemStatus("${it.receiptId}","${it.id}","consumed",true,${infoJson})'>消費＋買物</button>` : ''}<button type="button" class="btn btn-outline btn-sm" onclick="repeatBuyToShopping('${esc(it.name)}','${esc(it.category)}','${esc(it.storage)}')">＋買物再登録</button>${it.status !== 'wasted' ? `<button type="button" class="btn btn-danger btn-sm" onclick="setItemStatus('${it.receiptId}','${it.id}','wasted')">廃棄</button>` : ''}${it.status !== 'active' ? `<button type="button" class="btn btn-outline btn-sm" onclick="setItemStatus('${it.receiptId}','${it.id}','active')">戻す</button>` : ''}</div></div>`;
      }).join('');
    }

    function renderShoppingTemplates() {
      const el = document.getElementById('shopping-templates-grid'); if (!el) return;
      const tpls = appSettings.shoppingTemplates || [];
      el.innerHTML = tpls.length === 0 ? '<span style="font-size:0.8rem; color:var(--muted);">定例セットは未登録です</span>' : tpls.map((t) => `<button type="button" class="preset-btn" onclick="applyShoppingTemplate('${esc(t.id)}')"><span>${esc(t.title)}</span><span class="badge badge-blue">${(t.items || []).length}品目</span></button>`).join('');
    }

    async function applyShoppingTemplate(tplId) {
      const tpl = (appSettings.shoppingTemplates || []).find((x) => x.id === tplId); if (!tpl || !Array.isArray(tpl.items) || tpl.items.length === 0) return;
      const histMap = getProductStatsMap();
      for (const it of tpl.items) { const h = histMap.get(it.name); await apiFetch('/api/shopping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: it.name, qty: Number(it.qty) || 1, category: h?.category || 'その他', storage: h?.storage || '冷蔵' }) }); }
      showToast(`「${tpl.title}」(${tpl.items.length}点) を買い物リストに追加しました`);
    }

    function updateShoppingBestPriceHint() {
      const name = document.getElementById('s-name').value;
      const tpVal = Number(document.getElementById('s-target-price')?.value) || null;
      document.getElementById('s-best-hint').innerHTML = renderProductHintsHtml(name, null, tpVal);
    }

    async function addShoppingItem() {
      const nameEl = document.getElementById('s-name'), noteEl = document.getElementById('s-note'), tpEl = document.getElementById('s-target-price'), prioEl = document.getElementById('s-priority'), pDateEl = document.getElementById('s-planned-date'), name = nameEl.value.trim();
      if (!name) return showToast('商品名を入力してください');
      const hist = getProductStatsMap().get(name);
      const targetPrice = tpEl && tpEl.value.trim() !== '' ? Math.max(0, Math.round(Number(tpEl.value))) : null;
      await apiFetch('/api/shopping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, note: noteEl.value.trim(), targetPrice, priority: prioEl?.value || 'normal', plannedDate: pDateEl?.value || '', category: hist?.category || document.getElementById('s-cat').value, storage: hist?.storage || appSettings.storages[0] || '冷蔵', qty: Number(document.getElementById('s-qty').value) || 1 }) });
      nameEl.value = ''; noteEl.value = ''; if (tpEl) tpEl.value = ''; if (pDateEl) pDateEl.value = ''; if (prioEl) prioEl.value = 'normal'; document.getElementById('s-qty').value = 1; document.getElementById('s-best-hint').innerHTML = '';
    }

    async function changeShoppingQty(id, delta) { const target = shoppingList.find((x) => x.id === id); if (!target) return; const nextQty = Math.max(1, (Number(target.qty) || 1) + delta); if (nextQty !== Number(target.qty)) await apiFetch(`/api/shopping/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ qty: nextQty }) }); }
    async function changeShoppingAssignee(id, assignee) { await apiFetch(`/api/shopping/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ assignee }) }); }
    async function toggleShopping(id, checked) { await apiFetch(`/api/shopping/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ checked }) }); }
    async function deleteShopping(id) { await apiFetch(`/api/shopping/${id}`, { method: 'DELETE' }); }
    async function clearCheckedShopping() { await apiFetch('/api/shopping?onlyChecked=1', { method: 'DELETE' }); showToast('チェック済み項目を削除しました'); }

    async function copyShoppingListText() {
      const activeItems = shoppingList.filter((s) => !s.checked); if (activeItems.length === 0) return showToast('コピー対象の未購入アイテムがありません');
      const text = `【買い物リスト】\n${activeItems.map((s) => `・${s.priority === 'high' ? '【至急】' : ''}${s.name} ×${s.qty}${s.assignee ? ` [担当:${s.assignee}]` : ''}${s.target_price ? ` [上限${yen(s.target_price)}]` : ''}${s.planned_date ? ` (予定:${s.planned_date})` : ''}${s.note ? `（${s.note}）` : ''}`).join('\n')}`;
      try { await navigator.clipboard.writeText(text); showToast('買い物リストをクリップボードにコピーしました'); } catch { showToast('コピーに失敗しました'); }
    }

    async function transferCheckedToReceipt() {
      const checked = shoppingList.filter((s) => s.checked); if (checked.length === 0) return showToast('チェック済みの商品がありません');
      resetForm(); document.getElementById('items-container').innerHTML = ''; const prodMap = getProductStatsMap();
      checked.forEach((s) => { const h = prodMap.get(s.name); addItemRow({ janCode: s.jan_code || '', name: s.name, qty: s.qty, unitPrice: h?.lastPrice > 0 ? h.lastPrice : '', category: h?.category || s.category, storage: h?.storage || s.storage, taxMode: h?.taxMode || 'inc', expiryDate: h?.shelfDays != null ? addDays(todayStr(), h.shelfDays) : '' }); });
      await apiFetch('/api/shopping?onlyChecked=1', { method: 'DELETE' }); switchEntryMode('expense'); switchTab('entry'); showToast(`${checked.length}件をレシート入力へ転送しました`);
    }

    function renderShopping() {
      renderShoppingTemplates();
      const el = document.getElementById('shopping-list'), estEl = document.getElementById('shopping-est-total'), sortMode = document.getElementById('s-sort-mode')?.value || 'default', statsMap = getProductStatsMap(), unchecked = shoppingList.filter((s) => !s.checked);
      const estSum = unchecked.reduce((sum, s) => { const st = statsMap.get(s.name); const unit = s.target_price ? Number(s.target_price) : (st ? (st.minPrice > 0 ? st.minPrice : st.avgPrice) : 0); return sum + unit * Math.max(1, Number(s.qty) || 1); }, 0);
      if (estEl) estEl.textContent = `未購入概算: ${yen(estSum)}`;
      if (shoppingList.length === 0) { el.innerHTML = '<p style="text-align:center; color:var(--muted); margin:8px 0;">買い物リストは空です</p>'; return; }
      const prioRank = { high: 0, normal: 1, low: 2 }, payers = appSettings.payers || ['自分'];
      const sortedList = [...shoppingList].sort((a, b) => Boolean(a.checked) !== Boolean(b.checked) ? (a.checked ? 1 : -1) : sortMode === 'category' ? String(a.category || 'その他').localeCompare(String(b.category || 'その他'), 'ja') : sortMode === 'store' ? String(statsMap.get(a.name)?.minStore || '未指定').localeCompare(String(statsMap.get(b.name)?.minStore || '未指定'), 'ja') : ((prioRank[a.priority] ?? 1) - (prioRank[b.priority] ?? 1)));
      let lastGroup = null;
      el.innerHTML = sortedList.map((s) => {
        const st = statsMap.get(s.name); let groupHeader = '';
        if (!s.checked && (sortMode === 'category' || sortMode === 'store')) { const grp = sortMode === 'category' ? (s.category || 'その他') : (st?.minStore || '店舗履歴なし'); if (grp !== lastGroup) { lastGroup = grp; groupHeader = `<div class="shop-group-header">${sortMode === 'category' ? '📂 売り場: ' : '🏪 最安店舗: '}${esc(grp)}</div>`; } }
        const overBudget = s.target_price && st && st.minPrice > Number(s.target_price);
        const prioBadge = s.priority === 'high' ? '<span class="badge badge-danger">至急</span>' : s.priority === 'low' ? '<span class="badge badge-gray">低優先</span>' : '';
        return `${groupHeader}<div class="line-row"><label style="display:flex; align-items:center; gap:10px; margin:0; cursor:pointer; font-size:0.95rem; color:var(--text);"><input type="checkbox" style="width:18px; height:18px;" ${s.checked ? 'checked' : ''} onchange="toggleShopping('${s.id}', this.checked)" /><span class="${s.checked ? 'checked-text' : ''}">${prioBadge} <strong>${esc(s.name)}</strong> <span class="badge badge-gray">${esc(s.category)}</span>${s.planned_date ? `<span class="badge badge-warn">予定:${esc(s.planned_date)}</span>` : ''}${s.target_price ? `<span class="badge ${overBudget ? 'badge-danger' : 'badge-ok'}">目標上限: ${yen(s.target_price)}</span>` : ''}${st && st.minPrice > 0 ? `<span class="badge badge-blue">底値: ${esc(st.minStore)} ${yen(st.minPrice)} / 前回 ${yen(st.lastPrice)}</span>` : ''}${st && st.wasteCount > 0 ? `<span class="badge badge-danger">廃棄${st.wasteCount}回</span>` : ''}${s.note ? `<div style="font-size:0.78rem; color:#b45309;">メモ: ${esc(s.note)}</div>` : ''}</span></label><div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap;"><select style="width:auto; padding:2px 6px; font-size:0.76rem;" onchange="changeShoppingAssignee('${s.id}', this.value)"><option value="">担当なし</option>${payers.map((p) => `<option value="${esc(p)}" ${(s.assignee || '') === p ? 'selected' : ''}>${esc(p)}</option>`).join('')}</select><span class="qty-stepper"><button type="button" onclick="changeShoppingQty('${s.id}', -1)">−</button><span style="font-size:0.82rem; font-weight:700;">×${s.qty}</span><button type="button" onclick="changeShoppingQty('${s.id}', 1)">＋</button></span><button type="button" class="btn btn-outline btn-sm" onclick="deleteShopping('${s.id}')">削除</button></div></div>`;
      }).join('');
    }

    async function addSavingsGoal() {
      const titleEl = document.getElementById('goal-title'), targetEl = document.getElementById('goal-target'), deadlineEl = document.getElementById('goal-deadline'), title = titleEl.value.trim(), targetAmount = Math.round(Number(targetEl.value) || 0);
      if (!title || targetAmount <= 0) return showToast('目標名と目標金額を入力してください');
      const res = await apiFetch('/api/goals', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, targetAmount, deadline: deadlineEl.value }) });
      if (!res.ok) return showToast('目標の追加に失敗しました');
      titleEl.value = ''; targetEl.value = ''; deadlineEl.value = ''; showToast(`貯金目標「${title}」を追加しました`);
    }

    async function addSavingsAmount(id, delta) { await apiFetch(`/api/goals/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ addAmount: delta }) }); showToast(`${delta >= 0 ? '+' : ''}${yen(delta)} を反映しました`); }
    async function promptCustomSavings(id, title) { const raw = await showPromptNumberDialog(`「${title}」に追加する積立金額（円）を入力してください（マイナスで減額も可）`, '積立金額の指定'); if (raw === null) return; const num = Math.round(Number(raw)); if (!num || isNaN(num)) return showToast('有効な数値を入力してください'); await addSavingsAmount(id, num); }
    async function deleteSavingsGoal(id) { if (!(await showConfirmDialog('この貯金目標を削除しますか？', '貯金目標の削除', '削除する'))) return; await apiFetch(`/api/goals/${id}`, { method: 'DELETE' }); showToast('貯金目標を削除しました'); }

    function renderGoals() {
      const statsEl = document.getElementById('stats-goals-list'), homeEl = document.getElementById('home-goals-list');
      if (goalsList.length === 0) { statsEl.innerHTML = '<p style="color:var(--muted); margin:0; font-size:0.86rem;">貯金目標はまだ登録されていません</p>'; homeEl.innerHTML = '<p style="color:var(--muted); margin:4px 0; font-size:0.86rem;">登録された貯金目標はありません</p>'; return; }
      statsEl.innerHTML = goalsList.map((g) => { const target = Math.max(1, Number(g.target_amount) || 1), saved = Math.max(0, Number(g.saved_amount) || 0), remain = Math.max(0, target - saved), pct = Math.min(100, Math.round((saved / target) * 100)); return `<div class="sub-panel" style="margin-bottom:8px;"><div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:6px;"><div><strong>${esc(g.title)}</strong>${saved >= target ? '<span class="badge badge-ok" style="margin-left:4px;">🎉 達成!</span>' : `<span class="badge badge-blue" style="margin-left:4px;">${pct}%</span>`}${g.deadline ? `<span style="font-size:0.78rem; color:var(--muted); margin-left:6px;">目標日: ${esc(g.deadline)}</span>` : ''}</div><div style="font-size:0.88rem;"><strong style="color:var(--success);">${yen(saved)}</strong> / ${yen(target)}${saved < target ? `<span style="color:var(--muted); font-size:0.78rem;">（あと ${yen(remain)}）</span>` : ''}</div></div><div class="bar-track" style="height:10px; margin-bottom:8px;"><div class="bar-fill" style="width:${pct}%; background:${saved >= target ? 'var(--success)' : 'var(--primary)'};"></div></div><div style="display:flex; gap:6px; flex-wrap:wrap; justify-content:flex-end;"><button type="button" class="btn btn-outline btn-sm" onclick="addSavingsAmount('${g.id}', 1000)">+¥1,000</button><button type="button" class="btn btn-outline btn-sm" onclick="addSavingsAmount('${g.id}', 5000)">+¥5,000</button><button type="button" class="btn btn-primary btn-sm" onclick="promptCustomSavings('${g.id}', '${esc(g.title)}')">金額指定</button><button type="button" class="btn btn-danger btn-sm" onclick="deleteSavingsGoal('${g.id}')">削除</button></div></div>`; }).join('');
      homeEl.innerHTML = goalsList.slice(0, 4).map((g) => { const target = Math.max(1, Number(g.target_amount) || 1), saved = Math.max(0, Number(g.saved_amount) || 0), pct = Math.min(100, Math.round((saved / target) * 100)); return `<div class="bar-row" style="margin-bottom:8px;"><div class="bar-label" style="font-size:0.82rem;"><span><strong>${esc(g.title)}</strong> (${pct}%)</span><span>${yen(saved)} / ${yen(target)}</span></div><div class="bar-track" style="height:8px;"><div class="bar-fill" style="width:${pct}%; background:${saved >= target ? 'var(--success)' : 'var(--primary)'};"></div></div></div>`; }).join('');
    }

    async function addWallet() {
      const name = document.getElementById('wal-name')?.value?.trim() || '';
      const kind = document.getElementById('wal-kind')?.value || '現金';
      const balance = Math.round(Number(document.getElementById('wal-balance')?.value) || 0);
      if (!name) return showToast('口座・ウォレット名を入力してください');
      const res = await apiFetch('/api/wallets', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, kind, balance }) });
      if (res.ok) { document.getElementById('wal-name').value = ''; document.getElementById('wal-balance').value = ''; showToast('ウォレットを追加しました'); }
    }

    async function adjustWalletBalance(id, delta) {
      await apiFetch(`/api/wallets/${encodeURIComponent(id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ delta }) });
    }

    async function deleteWallet(id) {
      await apiFetch(`/api/wallets/${encodeURIComponent(id)}`, { method: 'DELETE' });
      showToast('ウォレットを削除しました');
    }

    function renderWallets() {
      const el = document.getElementById('stats-wallets');
      if (!el) return;
      const totalBal = walletsList.reduce((s, w) => s + (Number(w.balance) || 0), 0);
      el.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
          <h2 style="margin:0;">👛 口座・電子マネー・現金 残高トラッカー</h2>
          <strong style="color:var(--success); font-size:1rem;">合計残高: ${yen(totalBal)}</strong>
        </div>
        <div class="grid-4" style="margin-bottom:10px;">
          <input type="text" id="wal-name" placeholder="名称（例: 現金財布、PayPay、銀行）" />
          <select id="wal-kind"><option value="現金">現金</option><option value="QR決済">QR決済</option><option value="銀行口座">銀行口座</option><option value="IC・電子マネー">IC・電子マネー</option></select>
          <input type="number" id="wal-balance" placeholder="現在残高（円）" />
          <button type="button" class="btn btn-primary btn-sm" onclick="addWallet()">＋ 追加</button>
        </div>
        ${walletsList.length === 0 ? '<p style="color:var(--muted); margin:0; font-size:0.84rem;">登録されたウォレットはありません</p>' : walletsList.map((w) => `
          <div class="line-row" style="padding:6px 0; font-size:0.86rem;">
            <div><strong>${esc(w.name)}</strong> <span class="badge badge-gray">${esc(w.kind)}</span></div>
            <div style="display:flex; align-items:center; gap:6px;">
              <strong style="font-size:1rem; color:${Number(w.balance) >= 0 ? 'var(--primary)' : 'var(--danger)'};">${yen(w.balance)}</strong>
              <button type="button" class="btn btn-outline btn-sm" onclick="adjustWalletBalance('${esc(w.id)}', 1000)">+1,000</button>
              <button type="button" class="btn btn-outline btn-sm" onclick="adjustWalletBalance('${esc(w.id)}', -1000)">-1,000</button>
              <button type="button" class="btn btn-outline btn-sm" onclick="deleteWallet('${esc(w.id)}')">削除</button>
            </div>
          </div>`).join('')}
      `;
    }

    async function addSubscriptionItem() {
      const name = document.getElementById('sub-name')?.value?.trim() || '';
      const amount = Math.round(Number(document.getElementById('sub-amount')?.value) || 0);
      const cycle = document.getElementById('sub-cycle')?.value || 'monthly';
      const nextBillingDate = document.getElementById('sub-next-date')?.value || todayStr();
      const paymentMethod = document.getElementById('sub-pay')?.value || 'クレジットカード';
      if (!name || amount <= 0) return showToast('サービス名と金額（1円以上）を入力してください');
      const res = await apiFetch('/api/subscriptions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, amount, cycle, nextBillingDate, paymentMethod }) });
      if (res.ok) { document.getElementById('sub-name').value = ''; document.getElementById('sub-amount').value = ''; showToast('サブスクを登録しました'); }
    }

    async function deleteSubscriptionItem(id) {
      await apiFetch(`/api/subscriptions/${encodeURIComponent(id)}`, { method: 'DELETE' });
      showToast('サブスクを削除しました');
    }

    function renderSubscriptions() {
      const el = document.getElementById('stats-subscriptions');
      if (!el) return;
      const monthlyEst = subscriptionsList.reduce((s, sub) => s + (sub.cycle === 'yearly' ? Math.round((Number(sub.amount) || 0) / 12) : (Number(sub.amount) || 0)), 0);
      const yearlyEst = subscriptionsList.reduce((s, sub) => s + (sub.cycle === 'yearly' ? (Number(sub.amount) || 0) : (Number(sub.amount) || 0) * 12), 0);
      const sortedSubs = [...subscriptionsList].sort((a, b) => String(a.next_billing_date || '9999-12-31').localeCompare(String(b.next_billing_date || '9999-12-31')));
      const upcoming = sortedSubs.filter((sub) => { const d = sub.next_billing_date ? diffDays(sub.next_billing_date) : null; return d !== null && d <= 14; });
      const alertBanner = upcoming.length > 0 ? `<div class="warn-banner" style="margin-bottom:10px; padding:8px 12px; font-size:0.82rem;">🔔 14日以内に更新予定（または更新日超過）のサブスクが <strong>${upcoming.length}件</strong> あります: ${upcoming.map((s) => `${esc(s.name)}（${esc(s.next_billing_date)}）`).join(' / ')}</div>` : '';
      el.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;">
          <h2 style="margin:0;">📺 サブスクリプション一覧・更新日アラート</h2>
          <div style="display:flex; gap:6px; flex-wrap:wrap;">
            <span class="badge badge-purple">月換算: ${yen(monthlyEst)}/月</span>
            <span class="badge badge-blue">年額換算: ${yen(yearlyEst)}/年</span>
          </div>
        </div>
        ${alertBanner}
        <div class="grid-4" style="margin-bottom:10px;">
          <input type="text" id="sub-name" placeholder="サービス名（例: 動画配信、クラウド）" />
          <input type="number" id="sub-amount" min="1" placeholder="金額（円）" />
          <select id="sub-cycle"><option value="monthly">月額</option><option value="yearly">年額</option></select>
          <input type="date" id="sub-next-date" value="${todayStr()}" />
        </div>
        <div style="display:flex; gap:8px; margin-bottom:10px;">
          <select id="sub-pay" style="max-width:220px;">${(appSettings.paymentMethods || ['クレジットカード']).map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('')}</select>
          <button type="button" class="btn btn-primary btn-sm" onclick="addSubscriptionItem()">サブスクを追加</button>
        </div>
        ${sortedSubs.length === 0 ? '<p style="color:var(--muted); margin:0; font-size:0.84rem;">登録されたサブスクリプションはありません</p>' : sortedSubs.map((sub) => {
          const d = sub.next_billing_date ? diffDays(sub.next_billing_date) : null;
          const annualAmt = sub.cycle === 'yearly' ? (Number(sub.amount) || 0) : (Number(sub.amount) || 0) * 12;
          const alertBadge = d === null ? '' : d < 0 ? `<span class="badge badge-danger">更新日超過 (${Math.abs(d)}日)</span>` : d === 0 ? `<span class="badge badge-danger">本日更新</span>` : d <= 3 ? `<span class="badge badge-danger">あと${d}日で更新</span>` : d <= 14 ? `<span class="badge badge-warn">あと${d}日で更新</span>` : '';
          return `<div class="line-row" style="padding:6px 0; font-size:0.84rem;"><div><strong>${esc(sub.name)}</strong> <span class="badge badge-gray">${sub.cycle === 'yearly' ? '年額' : '月額'}</span> ${alertBadge}<div style="font-size:0.74rem; color:var(--muted);">次回更新日: ${esc(sub.next_billing_date)} / ${esc(sub.payment_method)} / 年換算 ${yen(annualAmt)}</div></div><div style="display:flex; align-items:center; gap:8px;"><strong>${yen(sub.amount)}</strong><button type="button" class="btn btn-outline btn-sm" onclick="deleteSubscriptionItem('${esc(sub.id)}')">削除</button></div></div>`;
        }).join('')}
      `;
    }

    function calcCardSchedulesSummary() {
      const schedules = appSettings.paymentSchedules || {}, today = todayStr(), [ty, tm] = today.split('-').map(Number), results = [];
      const settledMap = new Map(settledBillsList.map((sb) => [`${sb.method}::${sb.pay_date}`, sb]));

      for (const [method, rule] of Object.entries(schedules)) {
        if (!rule || !rule.enabled) continue;
        const closingDay = Math.min(31, Math.max(1, Number(rule.closingDay) || 31)), payMonthOffset = Math.min(2, Math.max(0, Number(rule.payMonthOffset ?? 1))), payDay = Math.min(31, Math.max(1, Number(rule.payDay) || 27)), cycles = [];
        for (const baseOffset of [-1, 0]) {
          const closeMonthDate = new Date(ty, tm - 1 + baseOffset, 1), cy = closeMonthDate.getFullYear(), cm = closeMonthDate.getMonth() + 1;
          const closeStr = `${cy}-${String(cm).padStart(2, '0')}-${String(Math.min(closingDay, new Date(cy, cm, 0).getDate())).padStart(2, '0')}`;
          const prevCloseMonthDate = new Date(cy, cm - 2, 1), pcy = prevCloseMonthDate.getFullYear(), pcm = prevCloseMonthDate.getMonth() + 1;
          const startDateObj = new Date(pcy, pcm - 1, Math.min(closingDay, new Date(pcy, pcm, 0).getDate()) + 1);
          const startStr = fmtYmd(startDateObj);
          const payMonthDate = new Date(cy, cm - 1 + payMonthOffset, 1), py = payMonthDate.getFullYear(), pm = payMonthDate.getMonth() + 1;
          const payDateStr = `${py}-${String(pm).padStart(2, '0')}-${String(Math.min(payDay, new Date(py, pm, 0).getDate())).padStart(2, '0')}`;
          const settledRecord = settledMap.get(`${method}::${payDateStr}`);
          if (payDateStr < today && !settledRecord) continue;
          const matched = receipts.filter((r) => !r.isDraft && (r.paymentMethod || '') === method && r.date >= startStr && r.date <= closeStr);
          cycles.push({ method, startStr, closeStr, payDateStr, amount: matched.reduce((s, r) => s + getReceiptTotal(r), 0), count: matched.length, settled: Boolean(settledRecord), settledId: settledRecord?.id || '' });
        }
        cycles.sort((a, b) => a.payDateStr.localeCompare(b.payDateStr)); results.push(...cycles);
      }
      results.sort((a, b) => a.payDateStr.localeCompare(b.payDateStr)); return results;
    }

    async function settleCardBill(method, payDate, amount) {
      const res = await apiFetch('/api/card-bills/settle', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ method, payDate, amount }) });
      if (res.ok) showToast(`${method} (${payDate}) を引落済みにしました`);
    }

    async function unsettleCardBill(settledId) {
      const res = await apiFetch(`/api/card-bills/settled/${encodeURIComponent(settledId)}`, { method: 'DELETE' });
      if (res.ok) showToast('引落済みを解除しました');
    }

    function renderCardBills() {
      const el = document.getElementById('stats-card-bills'), bills = calcCardSchedulesSummary();
      if (bills.length === 0) { el.innerHTML = '<h2>クレジットカード・後払い 引き落とし予定額</h2><p style="color:var(--muted); margin:0; font-size:0.86rem;">有効な締め日・引き落とし日設定がありません。「ユーザー設定」タブの「カード引落・予算」から設定できます。</p>'; return; }
      const unpaidTotal = bills.filter((b) => !b.settled).reduce((s, b) => s + b.amount, 0);
      el.innerHTML = `<div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:10px;"><h2 style="margin:0;">クレジットカード・後払い 引き落とし予定額</h2><strong style="color:var(--primary); font-size:1rem;">未引落予定合計: ${yen(unpaidTotal)}</strong></div>` + bills.map((b) => {
        const d = diffDays(b.payDateStr);
        const statusBadge = b.settled ? '<span class="badge badge-ok">引落済</span>' : (d === 0 ? '<span class="badge badge-danger">本日引落</span>' : d < 0 ? `<span class="badge badge-gray">${Math.abs(d)}日前</span>` : `<span class="badge badge-warn">あと${d}日</span>`);
        const actionBtn = b.settled ? `<button type="button" class="btn btn-outline btn-sm" onclick="unsettleCardBill('${esc(b.settledId)}')">未引落に戻す</button>` : `<button type="button" class="btn btn-success btn-sm" onclick="settleCardBill('${esc(b.method)}','${esc(b.payDateStr)}',${b.amount})">引落済にする</button>`;
        return `<div class="line-row" style="padding:7px 0;"><div><strong>${esc(b.method)}</strong><span style="margin-left:6px; font-size:0.84rem;">引落日: <strong>${esc(b.payDateStr)}</strong></span> ${statusBadge}<div style="font-size:0.76rem; color:var(--muted);">集計期間: ${esc(b.startStr)} 〜 ${esc(b.closeStr)}（${b.count}件）</div></div><div style="display:flex; align-items:center; gap:8px;"><strong style="font-size:1.08rem; color:${b.settled ? 'var(--muted)' : 'var(--primary)'}; text-decoration:${b.settled ? 'line-through' : 'none'};">${yen(b.amount)}</strong>${actionBtn}</div></div>`;
      }).join('');
    }

    async function recordTransferPayment(fromPayer, toPayer, amount) {
      const settledDate = todayStr();
      const res = await apiFetch('/api/settlements', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settledDate, fromPayer, toPayer, amount, memo: `${fromPayer} → ${toPayer} (${yen(amount)}) 精算済` }) });
      if (res.ok) showToast(`${fromPayer} → ${toPayer} (${yen(amount)}) を精算済みに記録しました`);
    }

    async function recordSplitSettlement() {
      const settledDate = todayStr();
      const res = await apiFetch('/api/settlements', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ settledDate, memo: '立替精算完了' }) });
      if (res.ok) showToast(`${settledDate} 時点までの立替精算を「精算済」として記録しました`);
    }

    async function deleteSplitSettlement(id) {
      const res = await apiFetch(`/api/settlements/${encodeURIComponent(id)}`, { method: 'DELETE' });
      if (res.ok) showToast('精算記録を取り消しました');
    }

    function renderBestPrices() {
      const el = document.getElementById('best-price-list'), q = (document.getElementById('best-price-search')?.value || '').trim().toLowerCase(), all = [...getProductStatsMap().values()].filter((s) => s.minPrice > 0 && (!q || s.name.toLowerCase().includes(q))).sort((a, b) => b.count - a.count);
      if (all.length === 0) { el.innerHTML = '<p style="color:var(--muted); margin:0; font-size:0.86rem;">価格履歴データがありません</p>'; return; }
      el.innerHTML = all.map((s) => {
        const recentHtml = (s.history || []).slice(-4).reverse().map((h) => `${esc(h.date)} ${esc(h.store)}: ${yen(h.price)}`).join(' / ');
        return `<div class="line-row" style="padding:7px 0;"><div><strong>${esc(s.name)}</strong> <span class="badge badge-gray">購入${s.count}回</span><div style="font-size:0.78rem; color:var(--muted);">店舗別底値: ${Object.entries(s.storeMins).sort((a, b) => a[1] - b[1]).map(([stName, p]) => `${esc(stName)}: ${yen(p)}`).join(' / ')}</div>${recentHtml ? `<div style="font-size:0.74rem; color:var(--muted);">直近推移: ${recentHtml}</div>` : ''}</div><div style="text-align:right;"><div style="font-weight:800; color:var(--primary);">底値 ${yen(s.minPrice)}</div><div style="font-size:0.75rem; color:var(--muted);">平均 ${yen(s.avgPrice)}</div></div></div>`;
      }).join('');
    }

    function printHouseholdReport() { window.print(); }

    // --- 月末の支出予測 ---
    // 変動費: 今月のペース（日割り×月日数）と過去3ヶ月平均を経過日数で加重平均
    // 固定費: 自動計上済み分＋今月まだ計上されていない有効な固定費ルール
    const RECURRING_AUTO_MEMO = '【固定費自動計上】';
    function calcMonthEndForecast(ym) {
      const today = todayStr(), thisYm = today.slice(0, 7);
      if (ym !== thisYm) return null;
      const [y, m] = ym.split('-').map(Number), totalDays = new Date(y, m, 0).getDate(), elapsed = Math.max(1, Number(today.slice(8, 10)));
      const isFixed = (r) => String(r.memo || '').includes(RECURRING_AUTO_MEMO);
      const monthReceipts = receipts.filter((r) => !r.isDraft && (r.date || '').startsWith(ym));
      const fixedPosted = monthReceipts.filter(isFixed).reduce((s, r) => s + getReceiptNetCost(r), 0);
      const variableSoFar = monthReceipts.filter((r) => !isFixed(r)).reduce((s, r) => s + getReceiptNetCost(r), 0);
      const fixedPending = recurringList.filter((r) => r.active && r.last_posted_ym !== ym).reduce((s, r) => s + (Number(r.amount) || 0), 0);
      const pastVar = [];
      for (let i = 1; i <= 3; i++) {
        const pym = fmtYm(new Date(y, m - 1 - i, 1));
        const list = receipts.filter((r) => !r.isDraft && !isFixed(r) && (r.date || '').startsWith(pym));
        if (list.length > 0) pastVar.push(list.reduce((s, r) => s + getReceiptNetCost(r), 0));
      }
      const pastAvg = pastVar.length ? pastVar.reduce((s, v) => s + v, 0) / pastVar.length : null;
      const pace = (variableSoFar / elapsed) * totalDays, weight = elapsed / totalDays;
      const variableForecast = Math.max(variableSoFar, pastAvg === null ? pace : weight * pace + (1 - weight) * pastAvg);
      const total = Math.round(variableForecast + fixedPosted + fixedPending);
      const budget = Number(appSettings.monthlyBudget) || 0;
      return { total, spentSoFar: variableSoFar + fixedPosted, fixedPending, budget, overBudget: budget > 0 ? total - budget : 0, elapsed, totalDays, hasHistory: pastAvg !== null };
    }
    function renderForecastCard(fc) {
      if (!fc) return '';
      const over = fc.budget > 0 && fc.overBudget > 0, color = fc.budget <= 0 ? 'var(--text)' : over ? 'var(--danger)' : 'var(--success)';
      const sub = fc.budget > 0 ? (over ? `⚠️ 予算を ${yen(fc.overBudget)} 超過する見込み` : `予算内（残 ${yen(-fc.overBudget)} 見込み）`) : '予算未設定';
      const detail = `${fc.elapsed}/${fc.totalDays}日経過・未計上の固定費 ${yen(fc.fixedPending)} を含む${fc.hasHistory ? '' : '・過去データなし'}`;
      return `<div class="stat-card" title="${esc(detail)}"><div class="label">📈 月末の支出予測（実質）</div><div class="val" style="color:${color}">${yen(fc.total)}</div><div style="font-size:0.73rem; color:${over ? 'var(--danger)' : 'var(--muted)'};">${sub}</div></div>`;
    }

    // --- 年間レポート（印刷 / PDF保存） ---
    function printAnnualReport() {
      const year = selectedMonth.slice(0, 4);
      const yReceipts = receipts.filter((r) => !r.isDraft && (r.date || '').startsWith(year)), yIncomes = incomes.filter((i) => (i.date || '').startsWith(year));
      if (yReceipts.length === 0 && yIncomes.length === 0) return showToast(`${year}年のデータがありません`);
      const budget = Number(appSettings.monthlyBudget) || 0;
      const months = Array.from({ length: 12 }, (_, i) => {
        const ym = `${year}-${String(i + 1).padStart(2, '0')}`;
        const rs = yReceipts.filter((r) => r.date.startsWith(ym));
        return { label: `${i + 1}月`, inc: yIncomes.filter((x) => x.date.startsWith(ym)).reduce((s, x) => s + (Number(x.amount) || 0), 0), exp: rs.reduce((s, r) => s + getReceiptTotal(r), 0), net: rs.reduce((s, r) => s + getReceiptNetCost(r), 0), count: rs.length };
      });
      const sum = (k) => months.reduce((s, m) => s + m[k], 0), incSum = sum('inc'), expSum = sum('exp'), netExpSum = sum('net');
      const catMap = {}, payMap = {}, storeMap = {}, incCatMap = {}, medical = [];
      let wastedAmt = 0, wastedCnt = 0;
      yReceipts.forEach((r) => {
        const tot = getReceiptTotal(r);
        payMap[r.paymentMethod || '現金'] = (payMap[r.paymentMethod || '現金'] || 0) + tot;
        const st = r.store || '不明'; if (!storeMap[st]) storeMap[st] = { amt: 0, cnt: 0 }; storeMap[st].amt += tot; storeMap[st].cnt += 1;
        (r.items || []).forEach((it) => {
          const sub = calcItemSubtotal(it), cat = it.category || 'その他';
          catMap[cat] = (catMap[cat] || 0) + sub;
          if (it.status === 'wasted') { wastedAmt += sub; wastedCnt++; }
          if (/医療|病院|薬|通院|歯科|クリニック/.test(`${cat} ${it.name}`)) medical.push({ date: r.date, store: st, name: it.name, sub });
        });
      });
      yIncomes.forEach((x) => { const c = x.category || 'その他'; incCatMap[c] = (incCatMap[c] || 0) + (Number(x.amount) || 0); });
      const sorted = (obj) => Object.entries(obj).sort((a, b) => b[1] - a[1]);
      const pct = (v, t) => (t > 0 ? `${((v / t) * 100).toFixed(1)}%` : '-');
      const catTotal = Object.values(catMap).reduce((s, v) => s + v, 0);
      const tbl = (head, rows) => `<table><thead><tr>${head.map((h) => `<th>${h}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table>`;
      const medicalSum = medical.reduce((s, x) => s + x.sub, 0);
      const html = `<!DOCTYPE html><html lang="ja"><head><meta charset="UTF-8"><title>${year}年 年間家計レポート</title><style>
        body{font-family:system-ui,"Hiragino Sans","Yu Gothic",sans-serif;color:#111;margin:24px;font-size:12px}
        h1{font-size:20px;margin:0 0 4px}h2{font-size:14px;margin:18px 0 6px;border-left:4px solid #2563eb;padding-left:6px}
        .meta{color:#555;margin-bottom:12px}.grid{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
        .box{border:1px solid #ccc;border-radius:6px;padding:8px}.box .l{color:#555;font-size:11px}.box .v{font-size:16px;font-weight:700}
        table{width:100%;border-collapse:collapse}th,td{border:1px solid #ccc;padding:4px 6px;text-align:right}th:first-child,td:first-child{text-align:left}th{background:#f1f5f9}
        .two{display:grid;grid-template-columns:1fr 1fr;gap:12px}.neg{color:#dc2626}.pos{color:#16a34a}.note{color:#555;font-size:11px}
        @media print{body{margin:10mm}h2{break-after:avoid}table{break-inside:auto}tr{break-inside:avoid}}
      </style></head><body>
        <h1>${year}年 年間家計レポート</h1><div class="meta">ユーザー: ${esc(currentUserName || '')}　作成日: ${todayStr()}　レシート ${yReceipts.length}件 / 収入 ${yIncomes.length}件</div>
        <div class="grid">
          <div class="box"><div class="l">年間収入</div><div class="v pos">${yen(incSum)}</div></div>
          <div class="box"><div class="l">年間支出</div><div class="v">${yen(expSum)}</div></div>
          <div class="box"><div class="l">実質収支（ポイント還元 ${yen(expSum - netExpSum)}）</div><div class="v ${incSum - netExpSum >= 0 ? 'pos' : 'neg'}">${incSum - netExpSum >= 0 ? '+' : ''}${yen(incSum - netExpSum)}</div></div>
          <div class="box"><div class="l">月平均支出 / 廃棄損失</div><div class="v">${yen(expSum / 12)}</div><div class="note">廃棄 ${yen(wastedAmt)}（${wastedCnt}点）</div></div>
        </div>
        <h2>月別収支</h2>
        ${tbl(['月', '収入', '支出', '実質支出', '収支差', ...(budget > 0 ? ['予算差'] : []), '件数'], [...months.map((m) => `<tr><td>${m.label}</td><td>${yen(m.inc)}</td><td>${yen(m.exp)}</td><td>${yen(m.net)}</td><td class="${m.inc - m.net >= 0 ? 'pos' : 'neg'}">${yen(m.inc - m.net)}</td>${budget > 0 ? `<td class="${budget - m.net >= 0 ? 'pos' : 'neg'}">${m.count ? yen(budget - m.net) : '-'}</td>` : ''}<td>${m.count}</td></tr>`), `<tr><th>合計</th><th>${yen(incSum)}</th><th>${yen(expSum)}</th><th>${yen(netExpSum)}</th><th>${yen(incSum - netExpSum)}</th>${budget > 0 ? '<th></th>' : ''}<th>${yReceipts.length}</th></tr>`])}
        <div class="two">
          <div><h2>カテゴリ別支出</h2>${tbl(['カテゴリ', '金額', '構成比'], sorted(catMap).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${yen(v)}</td><td>${pct(v, catTotal)}</td></tr>`))}<div class="note">※明細小計ベース（全体値引き前）</div></div>
          <div><h2>収入カテゴリ別</h2>${tbl(['カテゴリ', '金額', '構成比'], sorted(incCatMap).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${yen(v)}</td><td>${pct(v, incSum)}</td></tr>`))}
          <h2>支払方法別</h2>${tbl(['支払方法', '金額', '構成比'], sorted(payMap).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${yen(v)}</td><td>${pct(v, expSum)}</td></tr>`))}</div>
        </div>
        <h2>店舗別 支出上位10</h2>
        ${tbl(['店舗', '金額', '回数', '平均'], Object.entries(storeMap).sort((a, b) => b[1].amt - a[1].amt).slice(0, 10).map(([k, v]) => `<tr><td>${esc(k)}</td><td>${yen(v.amt)}</td><td>${v.cnt}</td><td>${yen(v.amt / v.cnt)}</td></tr>`))}
        <h2>医療費控除の参考（合計 ${yen(medicalSum)}）</h2>
        ${medical.length ? tbl(['日付', '支払先', '品目', '金額'], medical.sort((a, b) => a.date.localeCompare(b.date)).map((x) => `<tr><td>${esc(x.date)}</td><td>${esc(x.store)}</td><td>${esc(x.name)}</td><td>${yen(x.sub)}</td></tr>`)) : '<p class="note">該当する明細はありません。</p>'}
        <p class="note">※カテゴリ名・品目名に「医療・病院・薬・通院・歯科・クリニック」を含む明細を抽出した参考値です。申告の際は領収書等で必ずご確認ください。</p>
      </body></html>`;
      const w = window.open('', '_blank');
      if (!w) return showToast('ポップアップがブロックされました。許可してから再度お試しください');
      w.document.open(); w.document.write(html); w.document.close();
      setTimeout(() => { try { w.focus(); w.print(); } catch {} }, 300);
    }

    // --- ホーム画面ショートカット（manifest shortcuts）からの起動処理 ---
    function handleLaunchShortcut() {
      const params = new URLSearchParams(window.location.search), action = params.get('action'), tab = params.get('tab');
      if (!action && !tab) return;
      try { history.replaceState(null, '', window.location.pathname); } catch {}
      if (action === 'receipt' || action === 'income') {
        switchEntryMode(action === 'income' ? 'income' : 'expense'); switchTab('entry');
        if (action === 'receipt') setTimeout(() => { const f = document.getElementById('f-image'); if (f) f.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 100);
      } else if (['home', 'entry', 'history', 'calendar', 'expiry', 'shopping', 'stats'].includes(tab)) switchTab(tab);
    }

    function renderStats() {
      const periodLabelText = periodMode === 'all' ? '全期間' : periodMode === 'year' ? `${selectedMonth.slice(0, 4)}年` : selectedMonth, statsPeriodLbl = document.getElementById('stats-period-label');
      if (statsPeriodLbl) statsPeriodLbl.textContent = periodLabelText;
      const target = receipts.filter((r) => !r.isDraft && matchesSelectedPeriod(r.date)), targetIncomes = incomes.filter((i) => matchesSelectedPeriod(i.date));
      const incSum = targetIncomes.reduce((s, i) => s + (Number(i.amount) || 0), 0), expSum = target.reduce((s, r) => s + getReceiptTotal(r), 0), rewardSum = target.reduce((s, r) => s + (Number(r.rewardPoints) || 0), 0), netSum = incSum - (expSum - rewardSum);
      let consumed = 0, wasted = 0, wastedAmt = 0;
      const wastedItems = [], catMap = {}, payMap = {}, payerMap = {}, storeMap = {}, wasteRankMap = {};
      target.forEach((r) => {
        const tot = getReceiptTotal(r), rew = Number(r.rewardPoints) || 0, disc = Number(r.overallDiscount) || 0, pm = r.paymentMethod || '現金', py = r.payer || '自分', st = r.store || '不明';
        payMap[pm] = (payMap[pm] || 0) + tot; payerMap[py] = (payerMap[py] || 0) + tot;
        if (!storeMap[st]) storeMap[st] = { spend: 0, count: 0, disc: 0, rew: 0 };
        storeMap[st].spend += tot; storeMap[st].count += 1; storeMap[st].disc += disc; storeMap[st].rew += rew;
        (r.items || []).forEach((it) => { const sub = calcItemSubtotal(it); catMap[it.category || 'その他'] = (catMap[it.category || 'その他'] || 0) + sub; if (it.status === 'consumed') consumed++; if (it.status === 'wasted') { wasted++; wastedAmt += sub; wastedItems.push({ ...it, store: r.store, date: r.date, sub }); if (!wasteRankMap[it.name]) wasteRankMap[it.name] = { count: 0, amount: 0 }; wasteRankMap[it.name].count += 1; wasteRankMap[it.name].amount += sub; } });
      });
      const rate = consumed + wasted > 0 ? Math.round((consumed / (consumed + wasted)) * 100) : 100;
      document.getElementById('stats-summary').innerHTML = `<div class="stat-card"><div class="label">対象期間</div><div class="val" style="font-size:1rem;">${periodLabelText}</div></div><div class="stat-card"><div class="label">実質収支差額（還元 ${yen(rewardSum)}pt）</div><div class="val" style="color:${netSum >= 0 ? 'var(--success)' : 'var(--danger)'}">${netSum >= 0 ? '+' : ''}${yen(netSum)}</div></div><div class="stat-card"><div class="label">食材消費率</div><div class="val" style="color:var(--success)">${rate}%</div></div><div class="stat-card"><div class="label">廃棄損失額</div><div class="val" style="color:var(--danger)">${yen(wastedAmt)} (${wasted}点)</div></div>${periodMode === 'month' ? renderForecastCard(calcMonthEndForecast(selectedMonth)) : ''}`;
      renderWallets(); renderCardBills(); renderSubscriptions(); renderGoals();

      const months = [], [baseY, baseM] = selectedMonth.split('-').map(Number);
      for (let i = 11; i >= 0; i--) { const d = new Date(baseY, baseM - 1 - i, 1), ym = fmtYm(d); months.push({ ym, label: `${d.getMonth() + 1}月`, exp: receipts.filter((r) => !r.isDraft && (r.date || '').startsWith(ym)).reduce((s, r) => s + getReceiptTotal(r), 0), inc: incomes.filter((x) => (x.date || '').startsWith(ym)).reduce((s, x) => s + (Number(x.amount) || 0), 0) }); }
      const maxTrend = Math.max(...months.flatMap((m) => [m.exp, m.inc]), 1);
      document.getElementById('stats-trend-chart').innerHTML = months.map((m) => { const diff = m.inc - m.exp; return `<div class="trend-col" title="${m.ym} 収入:${yen(m.inc)} / 支出:${yen(m.exp)} / 差額:${yen(diff)}"><div class="trend-val" style="color:${diff >= 0 ? 'var(--success)' : 'var(--danger)'}">${diff === 0 ? '' : `${diff > 0 ? '+' : ''}${Math.round(diff / 1000)}k`}</div><div class="trend-bars-pair"><div class="trend-bar" style="height:${Math.round((m.inc / maxTrend) * 100)}%; background:var(--success);"></div><div class="trend-bar" style="height:${Math.round((m.exp / maxTrend) * 100)}%; background:var(--primary);"></div></div><div class="trend-lbl">${m.label}</div></div>`; }).join('');

      const allPayers = [...new Set([...(appSettings.payers || ['自分']), ...Object.keys(payerMap)])], totalAllPayers = Object.values(payerMap).reduce((s, v) => s + v, 0), settlementEl = document.getElementById('stats-settlement');
      if (allPayers.length <= 1) {
        settlementEl.innerHTML = `<h2>購入者（立替）集計</h2><p style="color:var(--muted); margin:0; font-size:0.86rem;">購入者: <strong>${esc(allPayers[0] || '自分')}</strong>（合計 ${yen(totalAllPayers)}）※管理画面から家族等の購入者を追加すると立替精算額を自動計算します。</p>`;
      } else {
        const latestSettle = splitSettlementsList[0];
        const cutoffDate = latestSettle ? latestSettle.settled_date : '';
        const unsettledReceipts = target.filter((r) => !cutoffDate || r.date > cutoffDate);
        const paidMap = {}, burdenMap = {};
        allPayers.forEach((p) => { paidMap[p] = 0; burdenMap[p] = 0; });
        unsettledReceipts.forEach((r) => {
          const p = r.payer || '自分';
          paidMap[p] = (paidMap[p] || 0) + getReceiptTotal(r);
          const items = r.items || [];
          if (items.length === 0) { burdenMap[p] = (burdenMap[p] || 0) + getReceiptTotal(r); return; }
          items.forEach((it) => {
            const sub = calcItemSubtotal(it), mode = it.splitMode || 'equal', spPayer = allPayers.includes(it.splitPayer) ? it.splitPayer : (r.payer || allPayers[0]);
            if (mode === 'sole') burdenMap[spPayer] = (burdenMap[spPayer] || 0) + sub;
            else if (mode === 'fixed' && Number(it.splitAmount) > 0) { const fixed = Math.min(sub, Number(it.splitAmount)); burdenMap[spPayer] = (burdenMap[spPayer] || 0) + fixed; const rem = Math.max(0, sub - fixed), others = allPayers.filter((x) => x !== spPayer); if (others.length > 0) others.forEach((o) => { burdenMap[o] = (burdenMap[o] || 0) + rem / others.length; }); else burdenMap[spPayer] = (burdenMap[spPayer] || 0) + rem; }
            else allPayers.forEach((x) => { burdenMap[x] = (burdenMap[x] || 0) + sub / allPayers.length; });
          });
        });
        const balances = allPayers.map((p) => ({ name: p, paid: paidMap[p] || 0, burden: Math.round(burdenMap[p] || 0), diff: Math.round((paidMap[p] || 0) - (burdenMap[p] || 0)) })).sort((a, b) => b.paid - a.paid);
        const debtors = balances.filter((b) => b.diff < 0).map((b) => ({ name: b.name, amt: Math.abs(b.diff) }));
        const creditors = balances.filter((b) => b.diff > 0).map((b) => ({ name: b.name, amt: b.diff }));
        const routes = [];
        let di = 0, ci = 0;
        while (di < debtors.length && ci < creditors.length) {
          const payAmt = Math.min(debtors[di].amt, creditors[ci].amt);
          if (payAmt > 0) routes.push({ from: debtors[di].name, to: creditors[ci].name, amount: payAmt });
          debtors[di].amt -= payAmt; creditors[ci].amt -= payAmt;
          if (debtors[di].amt === 0) di++;
          if (creditors[ci].amt === 0) ci++;
        }

        settlementEl.innerHTML = `
          <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:8px; margin-bottom:8px;">
            <h2 style="margin:0;">購入者別支出＆未精算立替バランス</h2>
            <button type="button" class="btn btn-success btn-sm" onclick="recordSplitSettlement()">本日付で全件精算済みにする</button>
          </div>
          ${latestSettle ? `<div style="font-size:0.78rem; color:var(--muted); margin-bottom:8px;">最終精算日: <strong>${esc(latestSettle.settled_date)}</strong>（これ以降の未精算分を集計中） <button type="button" class="btn btn-outline btn-sm" onclick="deleteSplitSettlement('${esc(latestSettle.id)}')">精算記録取消</button></div>` : ''}
          ${balances.map((b) => `<div class="line-row" style="padding:5px 0;"><span><strong>${esc(b.name)}</strong>（未精算立替: ${yen(b.paid)} / 負担額: ${yen(b.burden)}）</span><span class="badge ${b.diff >= 0 ? 'badge-ok' : 'badge-warn'}">${b.diff >= 0 ? `受取予定 +${yen(b.diff)}` : `支払予定 ${yen(b.diff)}`}</span></div>`).join('')}
          ${routes.length > 0 ? `<div class="sub-panel" style="margin-top:10px; margin-bottom:0;"><div class="sub-panel-title"><span>💸 推奨精算ルート</span></div>${routes.map((rt) => `<div class="line-row" style="padding:4px 0; font-size:0.86rem;"><span><strong>${esc(rt.from)}</strong> → <strong>${esc(rt.to)}</strong>: <strong style="color:var(--primary);">${yen(rt.amount)}</strong></span><button type="button" class="btn btn-primary btn-sm" onclick="recordTransferPayment('${esc(rt.from)}','${esc(rt.to)}',${rt.amount})">この送金を精算済みにする</button></div>`).join('')}</div>` : ''}
        `;
      }

      const storeEntries = Object.entries(storeMap).sort((a, b) => b[1].spend - a[1].spend).slice(0, 8), maxStore = storeEntries[0]?.[1].spend || 1;
      document.getElementById('stats-store-ranking').innerHTML = '<h2>店舗別ランキング（実質還元率）</h2>' + (storeEntries.length === 0 ? '<p style="color:var(--muted); margin:0;">データがありません</p>' : storeEntries.map(([st, info]) => {
        const benefit = info.disc + info.rew;
        const ratePct = info.spend > 0 ? Math.round((benefit / info.spend) * 1000) / 10 : 0;
        return `<div class="bar-row"><div class="bar-label"><span>${esc(st)} (${info.count}回) ${benefit > 0 ? `<span class="badge badge-ok">還元${ratePct}%</span>` : ''}</span><strong>${yen(info.spend)}</strong></div><div class="bar-track"><div class="bar-fill" style="width:${Math.round((info.spend / maxStore) * 100)}%; background:#059669;"></div></div></div>`;
      }).join(''));
      renderBestPrices();
      const payEntries = Object.entries(payMap).sort((a, b) => b[1] - a[1]), maxPay = payEntries[0]?.[1] || 1;
      document.getElementById('stats-payment').innerHTML = '<h2>支払方法別支出</h2>' + (payEntries.length === 0 ? '<p style="color:var(--muted); margin:0;">データがありません</p>' : payEntries.map(([p, v]) => `<div class="bar-row"><div class="bar-label"><span>${esc(p)}</span><strong>${yen(v)}</strong></div><div class="bar-track"><div class="bar-fill" style="width:${Math.round((v / maxPay) * 100)}%; background:#7c3aed;"></div></div></div>`).join(''));
      const entries = Object.entries(catMap).sort((a, b) => b[1] - a[1]), maxVal = entries[0]?.[1] || 1;
      document.getElementById('stats-category').innerHTML = '<h2>カテゴリ別支出</h2>' + (entries.length === 0 ? '<p style="color:var(--muted); margin:0;">データがありません</p>' : entries.map(([c, v]) => `<div class="bar-row"><div class="bar-label"><span>${esc(c)}</span><strong>${yen(v)}</strong></div><div class="bar-track"><div class="bar-fill" style="width:${Math.round((v / maxVal) * 100)}%"></div></div></div>`).join(''));
      const wasteRankEntries = Object.entries(wasteRankMap).sort((a, b) => b[1].amount - a[1].amount || b[1].count - a[1].count);
      document.getElementById('stats-waste-ranking').innerHTML = '<h2>よく廃棄する食材ランキング</h2>' + (wasteRankEntries.length === 0 ? '<p style="color:var(--muted); margin:0;">廃棄データはありません</p>' : wasteRankEntries.map(([name, info], idx) => `<div class="line-row" style="padding:5px 0;"><span><strong>${idx + 1}位 ${esc(name)}</strong> <span class="badge badge-danger">${info.count}回廃棄</span></span><strong style="color:var(--danger)">${yen(info.amount)}</strong></div>`).join(''));
      document.getElementById('stats-wasted-list').innerHTML = '<h2>廃棄された商品履歴</h2>' + (wastedItems.length === 0 ? '<p style="color:var(--muted); margin:0;">廃棄データはありません</p>' : wastedItems.map((it) => `<div class="line-row" style="padding:5px 0;"><span>${esc(it.name)} <span style="color:var(--muted); font-size:0.8rem;">(${esc(it.date)} ${esc(it.store)})</span></span><strong style="color:var(--danger)">${yen(it.sub)}</strong></div>`).join(''));
    }

    function renderAll() {
      if (activeTabName === 'home') renderHome(); else if (activeTabName === 'history') renderHistory(); else if (activeTabName === 'calendar') renderCalendar();
      else if (activeTabName === 'expiry') { renderExpiry(); renderStocks(); renderFreezeGuide(); } else if (activeTabName === 'shopping') renderShopping();
      else if (activeTabName === 'stats') renderStats(); else if (activeTabName === 'usersettings') renderUserSettingsPanel();
    }

    async function openAdminModal() {
      document.getElementById('admin-modal').classList.add('open'); document.getElementById('admin-lock-msg').textContent = '';
      if (isAdminUnlocked) { lastActivityAt = Date.now(); await loadAdminDetails(); } else { document.getElementById('admin-lock-box').style.display = 'block'; document.getElementById('admin-panel-body').style.display = 'none'; }
    }
    function closeAdminModal() { document.getElementById('admin-modal').classList.remove('open'); }

    async function submitAdminPassword() {
      const username = document.getElementById('admin-user-input').value.trim(), pw = document.getElementById('admin-pw-input').value, totpCode = document.getElementById('admin-totp-input')?.value?.trim() || '', msgEl = document.getElementById('admin-lock-msg');
      msgEl.textContent = '';
      if (!username) { msgEl.textContent = '管理者ユーザー名を入力してください'; document.getElementById('admin-user-input').focus(); return; }
      if (!pw) { msgEl.textContent = '管理パスワードを入力してください'; document.getElementById('admin-pw-input').focus(); return; }
      const res = await fetch('/api/admin/login', { method: 'POST', headers: buildSecurityHeaders({ 'Content-Type': 'application/json' }, 'POST'), body: JSON.stringify({ username, password: pw, totpCode }) });
      const json = await res.json();
      if (!res.ok) { msgEl.textContent = json.error || '管理者ユーザー名またはパスワードが正しくありません'; return; }
      if (json.userId) { activeUserId = json.userId; localStorage.setItem(ACTIVE_USER_KEY, activeUserId); }
      if (json.userName) currentUserName = json.userName;
      renderHeaderUserSelector(); document.getElementById('admin-pw-input').value = ''; if (document.getElementById('admin-totp-input')) document.getElementById('admin-totp-input').value = '';
      isAdminUnlocked = true; lastActivityAt = Date.now();
      await loadSettings(); await loadAllData(); await loadAdminDetails(); showToast('管理画面のロックを解除しました');
    }

    async function lockAdminPanel() { await fetch('/api/admin/logout', { method: 'POST', headers: buildSecurityHeaders({}, 'POST') }); isAdminUnlocked = false; document.getElementById('admin-lock-box').style.display = 'block'; document.getElementById('admin-panel-body').style.display = 'none'; showToast('管理画面をロックしました'); }
    function switchAdminTab(name) { document.querySelectorAll('#admin-modal .admin-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.atab === name)); document.querySelectorAll('#admin-modal .admin-pane').forEach((p) => p.classList.toggle('active', p.id === `apane-${name}`)); if (name === 'audit') loadAuditLogs(); }
    function switchUserSettingsSubTab(sub) { document.querySelectorAll('#tab-usersettings .admin-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.utab === sub)); document.querySelectorAll('#tab-usersettings .user-set-pane').forEach((p) => { p.style.display = p.id === `upane-${sub}` ? 'block' : 'none'; }); if (sub === 'profile') { loadMyLoginHistory(); loadMySessions(); } }

    async function loadMySessions() {
      const el = document.getElementById('uset-sessions-list');
      if (!el) return;
      const res = await apiFetch('/api/user/sessions');
      if (!res.ok) { el.textContent = '取得できませんでした'; return; }
      const rows = await res.json();
      el.innerHTML = rows.length === 0 ? '<span style="color:var(--muted);">記録されたアクティブセッションはありません</span>' : rows.map((s) => `<div class="line-row" style="padding:5px 0;"><div><strong>${esc(s.device_label || '不明な端末')}</strong> ${s.isCurrent ? '<span class="badge badge-ok">現在の端末</span>' : ''} <span style="color:var(--muted);">IP: ${esc(s.ip)}</span><div style="font-size:0.74rem; color:var(--muted);">最終利用: ${esc(s.last_seen_at)}</div></div>${!s.isCurrent ? `<button type="button" class="btn btn-outline btn-sm" onclick="revokeSingleSession('${esc(s.id)}')">ログアウト</button>` : ''}</div>`).join('');
    }

    async function revokeSingleSession(sid) {
      const res = await apiFetch(`/api/user/sessions/${encodeURIComponent(sid)}`, { method: 'DELETE' });
      if (res.ok) { showToast('対象端末のセッションを終了しました'); await loadMySessions(); }
    }

    async function loadMyLoginHistory() {
      const tbody = document.getElementById('uset-login-history-tbody');
      if (!tbody) return;
      const res = await apiFetch('/api/user/login-history');
      if (!res.ok) { tbody.innerHTML = '<tr><td colspan="4" style="text-align:center; color:var(--muted);">取得できませんでした</td></tr>'; return; }
      const rows = await res.json();
      tbody.innerHTML = rows.length === 0 ? '<tr><td colspan="4" style="text-align:center; color:var(--muted);">ログイン履歴はありません</td></tr>' : rows.map((r) => `<tr><td style="white-space:nowrap;">${esc(r.timestamp)}</td><td><code>${esc(r.ip)}</code></td><td><span class="badge ${r.action === 'LOGIN_SUCCESS' ? 'badge-ok' : r.action === 'LOGIN_FAIL' ? 'badge-danger' : 'badge-gray'}">${esc(r.action)}</span></td><td>${esc(r.detail)}</td></tr>`).join('');
    }

    function renderUserSettingsPanel() {
      if (!userSettingsDraft) userSettingsDraft = JSON.parse(JSON.stringify(appSettings));
      document.getElementById('uset-current-user-name').textContent = currentUserName || appSettings.currentUserName || activeUserId;
      document.getElementById('uset-monthly-budget').value = userSettingsDraft.monthlyBudget ?? 50000;
      document.getElementById('uset-warn-days').value = userSettingsDraft.expiryWarnDays ?? 3;
      updatePasswordLengthLabels();
      loadMyLoginHistory();
      loadMySessions();
      const selectedIcon = userSettingsDraft.avatarIcon || '👤', previewEl = document.getElementById('uset-avatar-preview'); if (previewEl) previewEl.textContent = selectedIcon;
      const gridEl = document.getElementById('uset-avatar-grid'); if (gridEl) gridEl.innerHTML = AVATAR_PRESETS.map((ico) => `<button type="button" class="avatar-option-btn ${ico === selectedIcon ? 'selected' : ''}" onclick="selectUserAvatar('${esc(ico)}')">${esc(ico)}</button>`).join('');
      const presets = userSettingsDraft.quickPresets || [];
      document.getElementById('uqp-cat').innerHTML = (userSettingsDraft.categories || []).map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
      document.getElementById('uqp-pay').innerHTML = (userSettingsDraft.paymentMethods || []).map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
      document.getElementById('uset-preset-list').innerHTML = presets.length === 0 ? '<p style="color:var(--muted); margin:4px 0;">定型支出ボタンはまだありません</p>' : presets.map((p, idx) => `<div class="line-row" style="padding:5px 0;"><span><strong>${esc(p.label)}</strong> ${yen(p.amount)} <span style="color:var(--muted);">(${esc(p.store)} / ${esc(p.paymentMethod)})</span></span><button type="button" class="btn btn-danger btn-sm" onclick="userSettingsDraft.quickPresets.splice(${idx},1); renderUserSettingsPanel();">削除</button></div>`).join('');
      const payers = userSettingsDraft.payers || ['自分'], pays = userSettingsDraft.paymentMethods || ['クレジットカード'];
      document.getElementById('urec-payer').innerHTML = payers.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
      document.getElementById('urec-pay').innerHTML = pays.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
      document.getElementById('uset-recurring-list').innerHTML = recurringList.length === 0 ? '<p style="color:var(--muted); margin:4px 0;">登録された固定費はありません</p>' : recurringList.map((r) => `<div class="line-row" style="padding:5px 0;"><span>毎月${r.day_of_month}日: <strong>${esc(r.title)}</strong> ${yen(r.amount)} (${esc(r.payer)} / ${esc(r.payment_method)})</span><div style="display:flex; gap:4px; flex-wrap:wrap;"><button type="button" class="btn btn-outline btn-sm" onclick="startEditRecurringRule('${r.id}')">編集</button><button type="button" class="btn btn-outline btn-sm" onclick="skipRecurringMonth('${r.id}', false)">今月スキップ</button><button type="button" class="btn btn-outline btn-sm" onclick="toggleUserRecurring('${r.id}', ${!r.active})">${r.active ? '有効中' : '停止中'}</button><button type="button" class="btn btn-danger btn-sm" onclick="deleteUserRecurring('${r.id}')">削除</button></div></div>`).join('');
      const incCats = userSettingsDraft.incomeCategories || ['給与・バイト'];
      document.getElementById('urinc-cat').innerHTML = incCats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
      document.getElementById('urinc-receiver').innerHTML = payers.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
      document.getElementById('uset-recurring-income-list').innerHTML = recurringIncomeList.length === 0 ? '<p style="color:var(--muted); margin:4px 0;">登録された定期収入はありません</p>' : recurringIncomeList.map((ri) => `<div class="line-row" style="padding:5px 0;"><span>毎月${ri.day_of_month}日: <strong>${esc(ri.title)}</strong> <span style="color:var(--success); font-weight:700;">+${yen(ri.amount)}</span> (${esc(ri.category)} / ${esc(ri.receiver)})</span><div style="display:flex; gap:4px; flex-wrap:wrap;"><button type="button" class="btn btn-outline btn-sm" onclick="startEditRecurringIncomeRule('${ri.id}')">編集</button><button type="button" class="btn btn-outline btn-sm" onclick="skipRecurringMonth('${ri.id}', true)">今月スキップ</button><button type="button" class="btn btn-outline btn-sm" onclick="toggleUserRecurringIncome('${ri.id}', ${!ri.active})">${ri.active ? '有効中' : '停止中'}</button><button type="button" class="btn btn-danger btn-sm" onclick="deleteUserRecurringIncome('${ri.id}')">削除</button></div></div>`).join('');
      const dowNames = ['日', '月', '火', '水', '木', '金', '土'], sales = userSettingsDraft.storeSales || [];
      document.getElementById('uset-sales-list').innerHTML = sales.length === 0 ? '<p style="color:var(--muted); margin:4px 0;">登録された特売日はありません</p>' : sales.map((s, idx) => `<div class="line-row" style="padding:5px 0;"><span><strong>${esc(s.store)}</strong>（${esc(s.type === 'dow' ? `毎週${(s.values || []).map((v) => dowNames[v] ?? v).join('・')}曜` : `毎月${(s.values || []).join('・')}日`)}）: ${esc(s.label)}</span><button type="button" class="btn btn-danger btn-sm" onclick="userSettingsDraft.storeSales.splice(${idx},1); renderUserSettingsPanel();">削除</button></div>`).join('');
      const tpls = userSettingsDraft.shoppingTemplates || [];
      document.getElementById('uset-templates-list').innerHTML = tpls.length === 0 ? '<p style="color:var(--muted); margin:4px 0;">登録された定例セットはありません</p>' : tpls.map((t, idx) => `<div class="line-row" style="padding:5px 0;"><div><strong>${esc(t.title)}</strong><div style="font-size:0.76rem; color:var(--muted);">${esc((t.items || []).map((i) => `${i.name}×${i.qty}`).join('、'))}</div></div><button type="button" class="btn btn-danger btn-sm" onclick="userSettingsDraft.shoppingTemplates.splice(${idx},1); renderUserSettingsPanel();">削除</button></div>`).join('');
      const cardWrap = document.getElementById('uset-card-schedules');
      if (cardWrap) {
        const methods = userSettingsDraft.paymentMethods || [], schedules = userSettingsDraft.paymentSchedules || {};
        cardWrap.innerHTML = methods.map((m) => { const rule = schedules[m] || { enabled: false, closingDay: 31, payMonthOffset: 1, payDay: 27 }; return `<div style="border-bottom:1px solid var(--border); padding:8px 0;"><div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:6px;"><strong>${esc(m)}</strong><label style="display:inline-flex; align-items:center; gap:5px; margin:0; cursor:pointer; color:var(--text);"><input type="checkbox" class="ucs-enabled" data-method="${esc(m)}" ${rule.enabled ? 'checked' : ''} style="width:auto;" />引落集計を有効にする</label></div><div class="grid-3"><div><label>締め日（31＝末日）</label><input type="number" class="ucs-close" data-method="${esc(m)}" min="1" max="31" value="${rule.closingDay}" oninput="clampDayInput(this)" onblur="clampDayInput(this, true)" /></div><div><label>引き落とし月</label><select class="ucs-offset" data-method="${esc(m)}"><option value="0" ${Number(rule.payMonthOffset) === 0 ? 'selected' : ''}>当月</option><option value="1" ${Number(rule.payMonthOffset) === 1 ? 'selected' : ''}>翌月</option><option value="2" ${Number(rule.payMonthOffset) === 2 ? 'selected' : ''}>翌々月</option></select></div><div><label>引き落とし日</label><input type="number" class="ucs-payday" data-method="${esc(m)}" min="1" max="31" value="${rule.payDay}" oninput="clampDayInput(this)" onblur="clampDayInput(this, true)" /></div></div></div>`; }).join('');
      }
      const catBWrap = document.getElementById('uset-cat-budgets');
      if (catBWrap) { const cats = userSettingsDraft.categories || [], budgets = userSettingsDraft.categoryBudgets || {}; catBWrap.innerHTML = cats.map((c) => `<div><label>${esc(c)}</label><input type="number" class="ucb-input" data-cat="${esc(c)}" min="0" step="1000" value="${budgets[c] || ''}" placeholder="未設定" /></div>`).join(''); }
    }

    function selectUserAvatar(ico) { if (!userSettingsDraft) userSettingsDraft = JSON.parse(JSON.stringify(appSettings)); userSettingsDraft.avatarIcon = ico; renderUserSettingsPanel(); }

    async function changeMyPassword() {
      const curEl = document.getElementById('upw-current'), newEl = document.getElementById('upw-new'), confEl = document.getElementById('upw-confirm'), currentPassword = curEl.value, newPassword = newEl.value.trim(), confirmPassword = confEl.value.trim();
      if (!currentPassword) return showToast('現在のパスワードを入力してください');
      if (newPassword.length < minPasswordLength) return showToast(`新しいパスワードは${minPasswordLength}文字以上で入力してください`);
      if (newPassword !== confirmPassword) return showToast('新しいパスワード（確認）が一致しません');
      const res = await apiFetch('/api/user/password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword, newPassword }) });
      const json = await res.json();
      if (!res.ok) return showToast(json.error || 'パスワード変更に失敗しました');
      curEl.value = ''; newEl.value = ''; confEl.value = ''; renderPasswordStrengthMeter('', 'upw-strength-meter');
      await loadSettings(); showToast('個人パスワードを変更しました');
    }

    function addUserQuickPreset() {
      const label = document.getElementById('uqp-label').value.trim(), store = document.getElementById('uqp-store').value.trim() || label, amount = Math.round(Number(document.getElementById('uqp-amount').value) || 0);
      if (!label || amount <= 0) return showToast('ボタン名と金額を入力してください');
      if (!Array.isArray(userSettingsDraft.quickPresets)) userSettingsDraft.quickPresets = [];
      userSettingsDraft.quickPresets.push({ id: `qp_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`, label, store, name: label.replace(/^[^\p{L}\p{N}]+/u, '').trim() || label, amount, category: document.getElementById('uqp-cat').value, paymentMethod: document.getElementById('uqp-pay').value });
      ['uqp-label', 'uqp-store', 'uqp-amount'].forEach((id) => { document.getElementById(id).value = ''; });
      renderUserSettingsPanel();
    }

    function startEditRecurringRule(id) {
      const r = recurringList.find((x) => x.id === id);
      if (!r) return;
      editingRecurringId = r.id;
      document.getElementById('urec-title').value = r.title || '';
      document.getElementById('urec-amount').value = r.amount || '';
      document.getElementById('urec-day').value = r.day_of_month || 25;
      document.getElementById('urec-payer').value = r.payer || '自分';
      document.getElementById('urec-pay').value = r.payment_method || 'クレジットカード';
      document.getElementById('urec-submit-btn').textContent = '固定費を更新';
      document.getElementById('urec-cancel-btn').style.display = 'inline-block';
    }

    function cancelEditRecurringRule() {
      editingRecurringId = null;
      document.getElementById('urec-title').value = '';
      document.getElementById('urec-amount').value = '';
      document.getElementById('urec-day').value = '25';
      document.getElementById('urec-submit-btn').textContent = '固定費を追加';
      document.getElementById('urec-cancel-btn').style.display = 'none';
    }

    async function submitUserRecurringRule() {
      const title = document.getElementById('urec-title').value.trim(), amount = Number(document.getElementById('urec-amount').value), dayRaw = Math.round(Number(document.getElementById('urec-day').value));
      if (!title || !amount) return showToast('項目名と月額を入力してください'); if (!Number.isInteger(dayRaw) || dayRaw < 1 || dayRaw > 31) return showToast('計上日は1〜31の間で指定してください');
      const url = editingRecurringId ? `/api/recurring/${editingRecurringId}` : '/api/recurring';
      const res = await apiFetch(url, { method: editingRecurringId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, amount, dayOfMonth: dayRaw, payer: document.getElementById('urec-payer').value, paymentMethod: document.getElementById('urec-pay').value }) });
      if (!res.ok) return showToast('固定費の保存に失敗しました');
      showToast(editingRecurringId ? '固定費を更新しました' : '固定費を追加しました');
      cancelEditRecurringRule();
      await loadAllData(); renderUserSettingsPanel();
    }

    async function skipRecurringMonth(id, isIncome) {
      const url = isIncome ? `/api/recurring-incomes/${id}/skip-month` : `/api/recurring/${id}/skip-month`;
      const res = await apiFetch(url, { method: 'POST' });
      if (res.ok) { showToast('今月分の自動計上をスキップしました'); await loadAllData(); renderUserSettingsPanel(); }
    }

    async function toggleUserRecurring(id, active) { await apiFetch(`/api/recurring/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active }) }); await loadAllData(); renderUserSettingsPanel(); }
    async function deleteUserRecurring(id) { if (!(await showConfirmDialog('この固定費を削除しますか？', '固定費の削除', '削除する'))) return; await apiFetch(`/api/recurring/${id}`, { method: 'DELETE' }); if (editingRecurringId === id) cancelEditRecurringRule(); await loadAllData(); renderUserSettingsPanel(); }

    function startEditRecurringIncomeRule(id) {
      const ri = recurringIncomeList.find((x) => x.id === id);
      if (!ri) return;
      editingRecurringIncomeId = ri.id;
      document.getElementById('urinc-title').value = ri.title || '';
      document.getElementById('urinc-amount').value = ri.amount || '';
      document.getElementById('urinc-day').value = ri.day_of_month || 25;
      document.getElementById('urinc-cat').value = ri.category || '給与・バイト';
      document.getElementById('urinc-receiver').value = ri.receiver || '自分';
      document.getElementById('urinc-submit-btn').textContent = '定期収入を更新';
      document.getElementById('urinc-cancel-btn').style.display = 'inline-block';
    }

    function cancelEditRecurringIncomeRule() {
      editingRecurringIncomeId = null;
      document.getElementById('urinc-title').value = '';
      document.getElementById('urinc-amount').value = '';
      document.getElementById('urinc-day').value = '25';
      document.getElementById('urinc-submit-btn').textContent = '定期収入を追加';
      document.getElementById('urinc-cancel-btn').style.display = 'none';
    }

    async function submitUserRecurringIncomeRule() {
      const title = document.getElementById('urinc-title').value.trim(), amount = Number(document.getElementById('urinc-amount').value), dayRaw = Math.round(Number(document.getElementById('urinc-day').value));
      if (!title || !amount) return showToast('項目名と金額を入力してください'); if (!Number.isInteger(dayRaw) || dayRaw < 1 || dayRaw > 31) return showToast('計上日は1〜31の間で指定してください');
      const url = editingRecurringIncomeId ? `/api/recurring-incomes/${editingRecurringIncomeId}` : '/api/recurring-incomes';
      const res = await apiFetch(url, { method: editingRecurringIncomeId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title, amount, dayOfMonth: dayRaw, category: document.getElementById('urinc-cat').value, receiver: document.getElementById('urinc-receiver').value }) });
      if (!res.ok) return showToast('定期収入の保存に失敗しました');
      showToast(editingRecurringIncomeId ? '定期収入を更新しました' : '定期収入を追加しました');
      cancelEditRecurringIncomeRule();
      await loadAllData(); renderUserSettingsPanel();
    }

    async function toggleUserRecurringIncome(id, active) { await apiFetch(`/api/recurring-incomes/${id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ active }) }); await loadAllData(); renderUserSettingsPanel(); }
    async function deleteUserRecurringIncome(id) { if (!(await showConfirmDialog('この定期収入を削除しますか？', '定期収入の削除', '削除する'))) return; await apiFetch(`/api/recurring-incomes/${id}`, { method: 'DELETE' }); if (editingRecurringIncomeId === id) cancelEditRecurringIncomeRule(); await loadAllData(); renderUserSettingsPanel(); }
    async function runUserRecurringNow() { const res = await apiFetch('/api/recurring/run', { method: 'POST' }); const json = await res.json(); showToast(`${json.count}件の固定費・定期収入を今月分に計上しました`); await loadAllData(); renderUserSettingsPanel(); }

    function toggleUserSaleValueInputs() { const type = document.getElementById('usale-type').value; document.getElementById('usale-dom-vals').style.display = type === 'dom' ? 'block' : 'none'; document.getElementById('usale-dow-val').style.display = type === 'dow' ? 'block' : 'none'; }

    function addUserSaleRule() {
      const store = document.getElementById('usale-store').value.trim(), label = document.getElementById('usale-label').value.trim() || '特売デー', type = document.getElementById('usale-type').value;
      if (!store) return showToast('店舗名を入力してください');
      const values = type === 'dow' ? [Number(document.getElementById('usale-dow-val').value)] : document.getElementById('usale-dom-vals').value.split(/[,\s、]+/).map((n) => Math.min(31, Math.max(1, Number(n)))).filter((n) => !isNaN(n) && n >= 1);
      if (values.length === 0) return showToast('1〜31の日付を入力してください');
      if (!Array.isArray(userSettingsDraft.storeSales)) userSettingsDraft.storeSales = [];
      userSettingsDraft.storeSales.push({ id: `sale_${Date.now()}`, store, type, values, label });
      ['usale-store', 'usale-label', 'usale-dom-vals'].forEach((id) => { document.getElementById(id).value = ''; });
      renderUserSettingsPanel();
    }

    function addUserTemplateRule() {
      const title = document.getElementById('utpl-title').value.trim(), rawItems = document.getElementById('utpl-items').value.trim();
      if (!title || !rawItems) return showToast('セット名と商品リストを入力してください');
      const items = rawItems.split(/[,、]+/).map((part) => { const clean = part.trim(), m = clean.match(/^(.+?)[×x*]\s*(\d+)$/i); return m ? { name: m[1].trim(), qty: Math.max(1, Number(m[2]) || 1) } : { name: clean, qty: 1 }; }).filter((it) => it.name);
      if (items.length === 0) return showToast('商品を1つ以上入力してください');
      if (!Array.isArray(userSettingsDraft.shoppingTemplates)) userSettingsDraft.shoppingTemplates = [];
      userSettingsDraft.shoppingTemplates.push({ id: `tpl_${Date.now()}`, title, items });
      document.getElementById('utpl-title').value = ''; document.getElementById('utpl-items').value = ''; renderUserSettingsPanel();
    }

    async function saveCurrentUserSettings() {
      if (!userSettingsDraft) return;
      const nextSchedules = {};
      document.querySelectorAll('#uset-card-schedules .ucs-enabled').forEach((chk) => { const m = chk.dataset.method, closeEl = document.querySelector(`#uset-card-schedules .ucs-close[data-method="${CSS.escape(m)}"]`), offsetEl = document.querySelector(`#uset-card-schedules .ucs-offset[data-method="${CSS.escape(m)}"]`), paydayEl = document.querySelector(`#uset-card-schedules .ucs-payday[data-method="${CSS.escape(m)}"]`); nextSchedules[m] = { enabled: chk.checked, closingDay: Math.min(31, Math.max(1, Number(closeEl?.value) || 31)), payMonthOffset: Number(offsetEl?.value ?? 1), payDay: Math.min(31, Math.max(1, Number(paydayEl?.value) || 27)) }; });
      const nextCatBudgets = {}; document.querySelectorAll('#uset-cat-budgets .ucb-input').forEach((inp) => { const val = Math.max(0, Math.round(Number(inp.value) || 0)); if (val > 0) nextCatBudgets[inp.dataset.cat] = val; });
      const res = await apiFetch('/api/user-settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ avatarIcon: userSettingsDraft.avatarIcon || '👤', monthlyBudget: Math.max(0, Number(document.getElementById('uset-monthly-budget').value) || 0), expiryWarnDays: Number(document.getElementById('uset-warn-days').value) || 3, categoryBudgets: nextCatBudgets, paymentSchedules: nextSchedules, quickPresets: userSettingsDraft.quickPresets || [], storeSales: userSettingsDraft.storeSales || [], shoppingTemplates: userSettingsDraft.shoppingTemplates || [] }) });
      if (!res.ok) return showToast('ユーザー設定の保存に失敗しました');
      await loadSettings(); renderQuickPresets(); renderShoppingTemplates(); renderAll(); showToast('ユーザー個別設定を保存しました');
    }

    async function loadAdminDetails() {
      const [sRes, bRes] = await Promise.all([apiFetch('/api/admin/settings'), apiFetch('/api/barcodes')]);
      if (!sRes.ok) { isAdminUnlocked = false; document.getElementById('admin-lock-box').style.display = 'block'; document.getElementById('admin-panel-body').style.display = 'none'; return; }
      adminDraft = await sRes.json(); barcodeMasterList = bRes.ok ? await bRes.json() : [];
      document.getElementById('admin-lock-box').style.display = 'none'; document.getElementById('admin-panel-body').style.display = 'block';
      renderAdminForm(); await loadAuditLogs();
    }

    function getFreeModelCatalog() {
      if (adminDraft?.ocrStatus?.catalog && Array.isArray(adminDraft.ocrStatus.catalog) && adminDraft.ocrStatus.catalog.length > 0) {
        return adminDraft.ocrStatus.catalog;
      }
      if (Array.isArray(appSettings.modelCatalog) && appSettings.modelCatalog.length > 0) {
        return appSettings.modelCatalog;
      }
      return [
        {
          id: 'onnx-community/Qwen3.5-2B-ONNX',
          name: 'Qwen3.5 2B ONNX（おすすめ・バランス型）',
          tier: 'バランス・推奨',
          license: 'Apache 2.0（無料）',
          approxSize: '約1.8〜2.5GB',
          recommendedRam: '4GB以上',
          summary: 'Qwen2.5-VLの後継世代にあたるマルチモーダルモデル。現行より軽量で推論が速く、日本語レシートの品目・金額抽出とJSON出力の安定性に優れます。',
          strengths: ['日本語OCRとJSON構造化が高精度', 'Linux CPUでも比較的軽快に動作', '汎用レシート〜献立生成まで万能']
        },
        {
          id: 'onnx-community/Qwen2.5-VL-3B-Instruct-ONNX',
          name: 'Qwen2.5-VL 3B Instruct ONNX（Transformers.js標準対応）',
          tier: '標準・Transformers.js対応',
          license: 'Apache 2.0（無料）',
          approxSize: '約2.3〜3.2GB',
          recommendedRam: '6GB以上',
          summary: 'Transformers.js向けONNX構成（preprocessor_config.json / onnx/*.onnx）が揃った実績ある3Bマルチモーダルモデル。日本語レシート読み取りとJSON整形に対応します。',
          strengths: ['Transformers.jsのONNX構成に完全対応', '日本語レシート項目抽出に対応', '標準的なLinux PC・サーバー向け']
        },
        {
          id: 'onnx-community/Qwen3.5-0.8B-ONNX',
          name: 'Qwen3.5 0.8B ONNX（超軽量・高速動作向け）',
          tier: '超軽量・高速',
          license: 'Apache 2.0（無料）',
          approxSize: '約0.7〜1.2GB',
          recommendedRam: '2〜4GB以上',
          summary: '0.8Bパラメータの超軽量モデル。ダウンロード容量とメモリ使用量を最小限に抑えられ、低スペックLinuxやCPU環境でも素早く応答します。',
          strengths: ['ダウンロード容量・メモリ消費が最小クラス', '低スペックLinux・CPU環境で高速', '印字がはっきりしたレシートに最適']
        },
        {
          id: 'onnx-community/gemma-3-4b-it-ONNX',
          name: 'Gemma 3 4B IT ONNX（自然文・献立提案向け）',
          tier: '自然文・献立特化',
          license: 'Gemma Terms（無料利用可）',
          approxSize: '約3.0〜4.2GB',
          recommendedRam: '8GB以上',
          summary: 'GoogleのGemma 3（4B）画像対応モデル。献立候補や家計アドバイスの自然な日本語生成に強みがあります。',
          strengths: ['自然な日本語文章・献立提案が得意', '画像＋テキストのマルチモーダル対応', 'メモリ8GB以上の環境向け']
        }
      ];
    }

    function renderSelectedModelFeatureCard() {
      const sel = document.getElementById('adm-model-download-select');
      const card = document.getElementById('adm-model-feature-card');
      if (!sel || !card) return;
      const catalog = getFreeModelCatalog();
      const meta = catalog.find((m) => m.id === sel.value) || catalog[0];
      if (!meta) return;
      const dlBadge = meta.downloaded
        ? `<span class="badge badge-ok">ダウンロード済 (${meta.sizeMB || 0} MB)</span>`
        : '<span class="badge badge-gray">未ダウンロード</span>';
      card.innerHTML = `
        <div style="display:flex; justify-content:space-between; align-items:center; flex-wrap:wrap; gap:6px; margin-bottom:6px;">
          <strong>${esc(meta.name)}</strong>
          <div>${dlBadge} <span class="badge badge-blue">${esc(meta.tier)}</span></div>
        </div>
        <div style="color:var(--muted); font-size:0.76rem; margin-bottom:6px;">
          モデルID: <code>${esc(meta.id)}</code> ／ 容量目安: <strong>${esc(meta.approxSize)}</strong> ／ 推奨メモリ: <strong>${esc(meta.recommendedRam)}</strong> ／ ライセンス: <strong>${esc(meta.license)}</strong>
        </div>
        <div style="margin-bottom:6px;">${esc(meta.summary)}</div>
        <div style="display:flex; gap:4px; flex-wrap:wrap;">
          ${(meta.strengths || []).map((st) => `<span class="badge badge-gray">✓ ${esc(st)}</span>`).join('')}
        </div>
      `;
    }

    function onChangeAdminModelSelect(modelId) {
      if (!adminDraft || !modelId) return;
      adminDraft.ocrModelId = modelId;
      const dlSel = document.getElementById('adm-model-download-select');
      if (dlSel && dlSel.value !== modelId) {
        dlSel.value = modelId;
        renderSelectedModelFeatureCard();
      }
    }

    function useSelectedModelOnly() {
      const dlSel = document.getElementById('adm-model-download-select');
      const useSel = document.getElementById('adm-ocr-model-select');
      if (!dlSel || !useSel || !adminDraft) return;
      useSel.value = dlSel.value;
      adminDraft.ocrModelId = dlSel.value;
      showToast('利用モデルを選択状態にしました（「OCR・モデル設定を保存」で確定）');
    }

    async function downloadAndActivateSelectedModel() {
      const dlSel = document.getElementById('adm-model-download-select');
      const modelId = dlSel?.value || adminDraft?.ocrModelId || 'onnx-community/Qwen3.5-2B-ONNX';
      const btn = document.getElementById('adm-model-download-btn');
      const progEl = document.getElementById('adm-model-download-progress');
      if (btn) btn.disabled = true;
      if (progEl) {
        progEl.style.display = 'block';
        progEl.textContent = `⬇️ 無料モデル「${modelId}」をダウンロード＆準備中です（初回は数分かかる場合があります）...`;
      }
      try {
        await apiFetch('/api/admin/settings', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ocrEngine: 'transformers', ocrModelId: modelId })
        });
        const res = await apiFetch('/api/admin/ocr/preload', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ engine: 'transformers', modelId })
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'ダウンロードに失敗しました');
        if (adminDraft) {
          adminDraft.ocrEngine = 'transformers';
          adminDraft.ocrModelId = modelId;
          adminDraft.ocrStatus = json.status;
        }
        await loadSettings();
        renderAdminForm();
        if (progEl) progEl.textContent = `✅ 「${modelId}」のダウンロードが完了し、利用可能になりました！`;
        showToast(`モデル「${modelId}」をダウンロードして有効化しました`);
      } catch (err) {
        if (progEl) progEl.textContent = `❌ ダウンロードエラー: ${err.message}`;
        showToast('モデルのダウンロードに失敗しました');
      } finally {
        if (btn) btn.disabled = false;
      }
    }

    async function preloadAdminOcr(engine) {
      const btnAi = document.getElementById('adm-ocr-preload-ai'), btnTess = document.getElementById('adm-ocr-preload-tess'), box = document.getElementById('adm-ocr-status-box');
      const modelId = document.getElementById('adm-ocr-model-select')?.value || adminDraft?.ocrModelId || '';
      if (btnAi) btnAi.disabled = true; if (btnTess) btnTess.disabled = true;
      if (box) box.textContent = `${engine} (${modelId || '既定'}) をロード中です（初回は数分かかる場合があります）...`;
      try {
        const res = await apiFetch('/api/admin/ocr/preload', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ engine, modelId }) });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error || 'ロード失敗');
        if (adminDraft) adminDraft.ocrStatus = json.status;
        renderAdminForm(); showToast(`${engine} モデルの準備が完了しました`);
      } catch (err) {
        if (box) box.textContent = `エラー: ${err.message}`; showToast('OCR事前ロードに失敗しました');
      } finally {
        if (btnAi) btnAi.disabled = false; if (btnTess) btnTess.disabled = false;
      }
    }

    async function unlockLoginKey(key) {
      const res = await apiFetch('/api/admin/locks/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) });
      if (res.ok) { showToast('ロックを解除しました'); await loadAdminDetails(); }
    }

    async function runDbVacuum() {
      const res = await apiFetch('/api/admin/vacuum', { method: 'POST' });
      const json = await res.json();
      if (res.ok) { if (adminDraft) adminDraft.stats = json.stats; renderAdminForm(); showToast('SQLiteデータベースを最適化しました'); }
      else showToast(json.error || '最適化に失敗しました');
    }

    async function verifyBackupFile(filename) {
      const passphrase = document.getElementById('adm-restore-key')?.value || '';
      const box = document.getElementById('adm-backup-verify-result');
      if (box) { box.style.display = 'block'; box.textContent = `「${filename}」の復号・整合性・復元差分を検証中...`; }
      const res = await apiFetch('/api/admin/backups/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename, passphrase }) });
      const json = await res.json();
      if (!box) return;
      if (!res.ok) {
        box.innerHTML = `<span style="color:var(--danger); font-weight:700;">❌ 検証失敗（${esc(filename)}）: ${esc(json.error || 'エラー')}</span>`;
      } else {
        box.innerHTML = `<span style="color:var(--success); font-weight:700;">✅ 検証OK（${esc(filename)}）</span><br>暗号化: ${json.wasEncrypted ? '復号成功' : 'なし'} / レシート: <strong>${json.receiptsCount}件</strong>（現在 ${json.currentReceiptsCount}件） / 収入: <strong>${json.incomesCount}件</strong>（現在 ${json.currentIncomesCount}件） / 画像: <strong>${json.imageCount}枚</strong>`;
      }
    }

    async function restoreFromBackupFile(filename) {
      const reauth = await showReauthDialog(`バックアップ「${filename}」から現在のデータベースとレシート画像を復元します。（復元前に自動スナップショットが退避されます）`, '復元時の管理者再認証', '復元を実行する');
      if (!reauth) return;
      const passphrase = document.getElementById('adm-restore-key')?.value || '';
      const res = await apiFetch('/api/admin/restore', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ filename, passphrase, adminPassword: reauth.adminPassword, reason: reauth.reason }) });
      const json = await res.json();
      if (!res.ok) return showToast(json.error || '復元に失敗しました');
      showToast(json.message || '復元完了しました');
      await loadSettings(); await loadAllData(); await loadAdminDetails();
    }

    async function loadAuditLogs() {
      const actionVal = encodeURIComponent(document.getElementById('adm-audit-action')?.value || 'ALL');
      const ipVal = encodeURIComponent(document.getElementById('adm-audit-ip')?.value?.trim() || '');
      const qVal = encodeURIComponent(document.getElementById('adm-audit-q')?.value?.trim() || '');
      const res = await apiFetch(`/api/admin/audit-logs?action=${actionVal}&ip=${ipVal}&q=${qVal}`);
      if (!res.ok) return;
      const logs = await res.json(), tbody = document.getElementById('adm-audit-tbody');
      tbody.innerHTML = logs.length === 0 ? '<tr><td colspan="4" style="text-align:center; color:var(--muted);">ログはありません</td></tr>' : logs.map((l) => `<tr><td style="white-space:nowrap;">${esc(l.timestamp)}</td><td><code>${esc(l.ip)}</code></td><td><strong>${esc(l.action)}</strong></td><td>${esc(l.detail)}</td></tr>`).join('');
    }

    async function verifyAuditLogChain() {
      const res = await apiFetch('/api/admin/audit-logs/verify-chain');
      const json = await res.json();
      const stEl = document.getElementById('adm-audit-chain-status');
      if (stEl) {
        stEl.textContent = json.message || '検証完了';
        stEl.style.color = json.ok ? 'var(--success)' : 'var(--danger)';
        stEl.style.fontWeight = '700';
      }
    }

    async function exportAuditLogsCSV() {
      const res = await apiFetch('/api/admin/audit-logs?action=ALL');
      if (!res.ok) return;
      const logs = await res.json();
      const rows = [['ID', '日時(JST)', 'IP', '操作', '詳細', 'チェーンハッシュ']];
      logs.forEach((l) => rows.push([l.id, l.timestamp, l.ip, l.action, l.detail, l.chain_hash || '']));
      downloadBlob(new Blob(['\uFEFF' + rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8;' }), `audit_logs_${todayStr()}.csv`);
    }

    async function clearAuditLogs() { if (!(await showConfirmDialog('監査ログをすべて消去しますか？', '監査ログ消去', '消去する'))) return; await apiFetch('/api/admin/audit-logs', { method: 'DELETE' }); await loadAuditLogs(); showToast('監査ログを消去しました'); }

    async function startSetupTotp() {
      const res = await apiFetch('/api/admin/totp/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enable: true }) });
      const json = await res.json();
      if (!res.ok) return showToast(json.error || 'TOTP発行に失敗しました');
      pendingTotpSecret = json.secret || '';
      document.getElementById('adm-totp-secret-val').textContent = pendingTotpSecret;
      document.getElementById('adm-totp-url-val').textContent = json.otpauthUrl || '';
      document.getElementById('adm-totp-setup-area').style.display = 'block';
      showToast('認証アプリにシークレットを追加し、6桁コードを入力してください');
    }

    async function confirmEnableTotp() {
      const code = document.getElementById('adm-totp-verify-code')?.value?.trim() || '';
      if (!code) return showToast('6桁のコードを入力してください');
      const res = await apiFetch('/api/admin/totp/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enable: true, secret: pendingTotpSecret, code }) });
      const json = await res.json();
      if (!res.ok) return showToast(json.error || '認証コードの確認に失敗しました');
      pendingTotpSecret = '';
      document.getElementById('adm-totp-verify-code').value = '';
      document.getElementById('adm-totp-setup-area').style.display = 'none';
      await loadAdminDetails();
      showToast('管理者2段階認証（TOTP）を有効化しました');
    }

    async function disableTotp() {
      const res = await apiFetch('/api/admin/totp/setup', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enable: false }) });
      if (res.ok) { await loadAdminDetails(); showToast('2段階認証を無効化しました'); }
    }

    function renderUsersEditor() {
      const el = document.getElementById('adm-users-list'); if (!el || !adminDraft) return;
      const users = adminDraft.users || [{ id: 'default', name: 'メインユーザー', password: '' }];
      el.innerHTML = users.map((u, idx) => `<div class="line-row" style="padding:6px 0; gap:6px;"><div style="display:flex; align-items:center; gap:6px; flex-wrap:wrap; flex:1;"><input type="text" class="user-name-edit" data-idx="${idx}" value="${esc(u.name || '')}" placeholder="アカウント名" style="width:130px; padding:4px 8px; font-size:0.82rem; font-weight:700;" /><select class="user-role-edit" data-idx="${idx}" style="width:105px; padding:4px 6px; font-size:0.78rem;"><option value="member" ${(u.role || 'member') === 'member' ? 'selected' : ''}>一般操作</option><option value="readonly" ${u.role === 'readonly' ? 'selected' : ''}>閲覧のみ</option></select>${u.id !== 'default' ? `<label style="display:inline-flex; align-items:center; gap:3px; margin:0; font-size:0.76rem; cursor:pointer; color:var(--danger);"><input type="checkbox" class="user-susp-edit" data-idx="${idx}" ${u.suspended ? 'checked' : ''} style="width:auto;" />凍結</label>` : ''}<span style="font-size:0.72rem; color:var(--muted);">(ID: ${esc(u.id)})</span>${u.id === activeUserId ? '<span class="badge badge-ok">表示中</span>' : ''}</div><div style="display:flex; gap:4px; align-items:center; flex-wrap:wrap;"><input type="password" class="user-pw-edit" data-idx="${idx}" value="" placeholder="PWリセット（${minPasswordLength}文字以上）" autocomplete="new-password" style="width:170px; padding:4px 8px; font-size:0.8rem;" />${u.id !== activeUserId ? `<button type="button" class="btn btn-outline btn-sm" onclick="switchActiveUser('${esc(u.id)}'); renderUsersEditor();">切替</button>` : ''}${u.id !== 'default' ? `<button type="button" class="btn btn-danger btn-sm" onclick="removeAppUser(${idx})">削除</button>` : ''}</div></div>`).join('');
      el.querySelectorAll('.user-name-edit').forEach((inp) => inp.addEventListener('input', (e) => { if (adminDraft.users[Number(e.target.dataset.idx)]) adminDraft.users[Number(e.target.dataset.idx)].name = e.target.value; }));
      el.querySelectorAll('.user-role-edit').forEach((sel) => sel.addEventListener('change', (e) => { if (adminDraft.users[Number(e.target.dataset.idx)]) adminDraft.users[Number(e.target.dataset.idx)].role = e.target.value; }));
      el.querySelectorAll('.user-susp-edit').forEach((chk) => chk.addEventListener('change', (e) => { if (adminDraft.users[Number(e.target.dataset.idx)]) adminDraft.users[Number(e.target.dataset.idx)].suspended = e.target.checked; }));
      el.querySelectorAll('.user-pw-edit').forEach((inp) => inp.addEventListener('input', (e) => { if (adminDraft.users[Number(e.target.dataset.idx)]) adminDraft.users[Number(e.target.dataset.idx)].password = e.target.value; }));
    }

    function addAppUser() {
      if (!adminDraft) return;
      const nameEl = document.getElementById('adm-new-user-name'), pwEl = document.getElementById('adm-new-user-pw'), name = nameEl.value.trim(), pw = pwEl.value.trim();
      if (!name) return showToast('ユーザー名を入力してください');
      if (!pw || pw.length < minPasswordLength) return showToast(`パスワードは${minPasswordLength}文字以上で必須入力です`);
      if (!Array.isArray(adminDraft.users)) adminDraft.users = [];
      if (adminDraft.users.some((u) => u.name.toLowerCase() === name.toLowerCase())) return showToast('同名のユーザーがすでに存在します');
      adminDraft.users.push({ id: `u_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 5)}`, name, role: 'member', suspended: false, password: pw });
      nameEl.value = ''; pwEl.value = ''; renderUsersEditor(); showToast(`ユーザー「${name}」を追加しました（「保存」ボタンで確定）`);
    }

    function removeAppUser(idx) {
      if (!adminDraft || !Array.isArray(adminDraft.users)) return;
      const target = adminDraft.users[idx]; if (!target || target.id === 'default') return showToast('デフォルトユーザーは削除できません');
      adminDraft.users.splice(idx, 1); if (activeUserId === target.id) { activeUserId = 'default'; localStorage.setItem(ACTIVE_USER_KEY, 'default'); }
      renderUsersEditor();
    }

    function renderSortableTagList(containerId, key) { const container = document.getElementById(containerId), list = adminDraft?.[key] || []; container.innerHTML = list.map((val, idx) => `<span class="tag-chip" data-idx="${idx}"><span class="grip" aria-hidden="true">⋮⋮</span><span>${esc(val)}</span><button type="button" class="del-btn" onclick="removeMasterTag('${key}', ${idx})">×</button></span>`).join(''); attachPointerSort(container, key); }

    function attachPointerSort(container, key) {
      let dragIdx = null, overIdx = null;
      container.querySelectorAll('.tag-chip').forEach((chip) => {
        chip.addEventListener('pointerdown', (e) => { if (e.target.closest('.del-btn')) return; dragIdx = Number(chip.dataset.idx); overIdx = dragIdx; chip.classList.add('is-dragging'); chip.setPointerCapture(e.pointerId); });
        chip.addEventListener('pointermove', (e) => { if (dragIdx === null) return; chip.style.visibility = 'hidden'; const elUnder = document.elementFromPoint(e.clientX, e.clientY); chip.style.visibility = ''; const targetChip = elUnder?.closest('.tag-chip'); container.querySelectorAll('.tag-chip').forEach((c) => c.classList.remove('drag-over')); if (targetChip && container.contains(targetChip)) { const idx = Number(targetChip.dataset.idx); if (idx !== dragIdx) { overIdx = idx; targetChip.classList.add('drag-over'); } else overIdx = dragIdx; } });
        const finishDrag = () => { if (dragIdx === null) return; const from = dragIdx, to = overIdx; dragIdx = null; overIdx = null; container.querySelectorAll('.tag-chip').forEach((c) => c.classList.remove('is-dragging', 'drag-over')); if (to !== null && from !== to && adminDraft && Array.isArray(adminDraft[key])) { const list = adminDraft[key], [moved] = list.splice(from, 1); list.splice(to, 0, moved); renderAdminForm(); } };
        chip.addEventListener('pointerup', finishDrag); chip.addEventListener('pointercancel', finishDrag);
      });
    }

    function renderAdminForm() {
      if (!adminDraft) return;
      document.getElementById('adm-def-tax').value = adminDraft.defaultTaxType || '内税'; document.getElementById('adm-auto-barcode').checked = adminDraft.autoUpdateBarcodeOnSave !== false; updatePasswordLengthLabels();
      const payers = adminDraft.payers || ['自分'];
      document.getElementById('adm-def-payer').innerHTML = payers.map((p) => `<option value="${esc(p)}" ${adminDraft.defaultPayer === p ? 'selected' : ''}>${esc(p)}</option>`).join('');
      document.getElementById('adm-def-payment').innerHTML = adminDraft.paymentMethods.map((p) => `<option value="${esc(p)}" ${adminDraft.defaultPayment === p ? 'selected' : ''}>${esc(p)}</option>`).join('');
      renderUsersEditor(); renderSortableTagList('adm-payer-tags', 'payers'); renderSortableTagList('adm-stor-tags', 'storages'); renderSortableTagList('adm-cat-tags', 'categories'); renderSortableTagList('adm-inccat-tags', 'incomeCategories'); renderSortableTagList('adm-pay-tags', 'paymentMethods');
      const janCatSel = document.getElementById('adm-jan-cat'); if (janCatSel) janCatSel.innerHTML = (adminDraft.categories || ['その他']).map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join('');
      const janStorSel = document.getElementById('adm-jan-stor'); if (janStorSel) janStorSel.innerHTML = (adminDraft.storages || ['冷蔵', '冷凍', '常温']).map((s) => `<option value="${esc(s)}">${esc(s)}</option>`).join('');
      document.getElementById('adm-barcode-list').innerHTML = barcodeMasterList.length === 0 ? '<p style="color:var(--muted); margin:4px 0;">学習済みJANコードはまだありません</p>' : barcodeMasterList.map((b) => `<div class="line-row" style="padding:4px 0;"><span><code>${esc(b.jan_code)}</code> : <strong>${esc(b.name)}</strong> (${yen(b.unit_price)} / ${esc(b.category)} / ${esc(b.storage || '冷蔵')})</span><button type="button" class="btn btn-outline btn-sm" onclick="deleteBarcode('${esc(b.jan_code)}')">削除</button></div>`).join('');
      const stores = adminDraft.stats?.stores || []; document.getElementById('adm-merge-from').innerHTML = stores.length === 0 ? '<option value="">登録済み店舗なし</option>' : stores.map((st) => `<option value="${esc(st.store)}">${esc(st.store)} (${st.count}件)</option>`).join('');
      const items = adminDraft.stats?.itemNames || []; document.getElementById('adm-item-merge-from').innerHTML = items.length === 0 ? '<option value="">登録済み商品なし</option>' : items.map((it) => `<option value="${esc(it.name)}">${esc(it.name)} (${it.count}件)</option>`).join('');

      const expScopeEl = document.getElementById('exp-scope');
      if (expScopeEl) {
        expScopeEl.innerHTML = `<option value="all">全期間</option><option value="month">選択月（${esc(selectedMonth)}）</option><option value="year">選択年（${esc(selectedMonth.slice(0, 4))}年）</option>`;
      }

      const ocrSt = adminDraft.ocrStatus || {}, ocrStBox = document.getElementById('adm-ocr-status-box');
      if (ocrStBox) {
        ocrStBox.innerHTML = `
          <div>AIモデル: <strong>${esc(ocrSt.modelId || '-')}</strong> (${esc(ocrSt.device || 'cpu')}) — ${ocrSt.transformersLoaded ? '<span class="badge badge-ok">メモリ展開済</span>' : ocrSt.transformersLoading ? '<span class="badge badge-warn">ロード中...</span>' : '<span class="badge badge-gray">未ロード</span>'}（キャッシュ: ${ocrSt.modelsCacheMB ?? 0} MB）</div>
          <div style="margin-top:4px;">Tesseract: ${ocrSt.tesseractLoaded ? '<span class="badge badge-ok">準備完了</span>' : '<span class="badge badge-gray">未ロード</span>'}（キャッシュ: ${ocrSt.tessdataCacheMB ?? 0} MB）</div>
        `;
      }
      const catalog = getFreeModelCatalog();
      const activeMid = adminDraft.ocrModelId || ocrSt.modelId || catalog[0]?.id || 'onnx-community/Qwen3.5-2B-ONNX';
      const useModelSel = document.getElementById('adm-ocr-model-select');
      const dlModelSel = document.getElementById('adm-model-download-select');
      const modelOptsHtml = catalog.map((m) => `<option value="${esc(m.id)}">${esc(m.name)} ${m.downloaded ? '[済]' : '[未DL]'}</option>`).join('');
      if (useModelSel) {
        useModelSel.innerHTML = modelOptsHtml;
        if (![...useModelSel.options].some((o) => o.value === activeMid)) {
          const extra = document.createElement('option');
          extra.value = activeMid;
          extra.textContent = `${activeMid}（カスタム）`;
          useModelSel.appendChild(extra);
        }
        useModelSel.value = activeMid;
      }
      if (dlModelSel) {
        dlModelSel.innerHTML = modelOptsHtml;
        dlModelSel.value = catalog.some((m) => m.id === activeMid) ? activeMid : catalog[0]?.id;
        renderSelectedModelFeatureCard();
      }
      document.getElementById('adm-ocr-engine').value = adminDraft.ocrEngine || 'transformers'; document.getElementById('adm-ocr-maxside').value = String(adminDraft.ocrMaxSide || 1260); document.getElementById('adm-ocr-autorun').checked = Boolean(adminDraft.ocrAutoRun);

      const st = adminDraft.stats || {}; document.getElementById('adm-sys-stats').innerHTML = `<div class="stat-card"><div class="label">レシート / 収入</div><div class="val">${st.receiptCount ?? 0} / ${st.incomeCount ?? 0}</div></div><div class="stat-card"><div class="label">バックアップ (${st.backupFileCount ?? 0}/${st.backupMaxFiles ?? 20})</div><div class="val">${st.backupTotalKB ?? 0} KB</div></div><div class="stat-card"><div class="label">SQLite DB / RSS</div><div class="val">${st.dbSizeKB ?? 0} KB / ${st.rssMB ?? 0} MB</div></div><div class="stat-card"><div class="label">画像保存容量</div><div class="val">${st.uploadSizeMB ?? '0.00'} MB</div></div>`;
      const healthBanner = document.getElementById('adm-health-banner');
      if (healthBanner) {
        const diskTxt = st.freeDiskMB !== null && st.freeDiskMB !== undefined ? `空き容量: <strong>${st.freeDiskMB} MB</strong>` : '空き容量: 取得対象外';
        const encTxt = st.backupEncrypted ? '<span class="badge badge-ok">AES暗号化: 有効</span>' : '<span class="badge badge-warn">AES暗号化: 未設定（平文）</span>';
        const mirTxt = st.backupMirrorConfigured ? '<span class="badge badge-blue">外部ミラー: 有効</span>' : '';
        const atRestTxt = `保存時暗号化(画像:${st.fileEncrypted ? 'ON' : 'OFF'} / メモ:${st.fieldEncrypted ? 'ON' : 'OFF'})`;
        healthBanner.innerHTML = `<div>${diskTxt} ／ ${encTxt} ${mirTxt} ／ <span class="badge badge-gray">${atRestTxt}</span></div><button type="button" class="btn btn-outline btn-sm" onclick="runDbVacuum()">🧹 DB最適化 (VACUUM)</button>`;
      }
      document.getElementById('adm-unused-info').textContent = `未使用画像ファイル: ${st.unusedCount ?? 0} 件 (${st.unusedSizeMB ?? '0.00'} MB)`;
      const lans = adminDraft.lanAddresses || []; document.getElementById('adm-lan-urls').innerHTML = '<strong>他端末アクセス用URL（同一Wi-Fi内）:</strong><br>' + (lans.length > 0 ? lans.map((u) => `<code>${esc(u)}</code>`).join(' / ') : 'ローカルネットワーク未検出');
      const backups = adminDraft.backups || []; document.getElementById('adm-backup-list').innerHTML = backups.length === 0 ? '<p style="color:var(--muted); margin:4px 0;">バックアップファイルはまだありません</p>' : backups.map((b) => `<div class="line-row" style="padding:5px 0;"><span>${esc(b.filename)} (${b.sizeKB} KB)</span><div style="display:flex; gap:4px;"><button type="button" class="btn btn-outline btn-sm" onclick="verifyBackupFile('${esc(b.filename)}')">検証</button><button type="button" class="btn btn-primary btn-sm" onclick="restoreFromBackupFile('${esc(b.filename)}')">復元</button><a class="btn btn-outline btn-sm" href="/api/admin/backups/${encodeURIComponent(b.filename)}">DL</a></div></div>`).join('');

      const locks = adminDraft.locks || [], locksEl = document.getElementById('adm-locks-list');
      if (locksEl) {
        locksEl.innerHTML = locks.length === 0
          ? '<span style="color:var(--muted);">現在ロック中・失敗カウント記録中のIP/アカウントはありません</span>'
          : locks.map((lk) => `<div class="line-row" style="padding:4px 0;"><span><code>${esc(lk.key)}</code> — ${lk.locked ? `<span class="badge badge-danger">ロック中 (残${lk.remainSec}秒)</span>` : `<span class="badge badge-warn">失敗${lk.count}回</span>`}</span><button type="button" class="btn btn-outline btn-sm" onclick="unlockLoginKey('${esc(lk.key)}')">解除</button></div>`).join('');
      }
      const totpBox = document.getElementById('adm-totp-status-box');
      if (totpBox) totpBox.innerHTML = adminDraft.totpEnabled ? '現在の状態: <span class="badge badge-ok">2段階認証 (TOTP) 有効</span>' : '現在の状態: <span class="badge badge-gray">2段階認証 (TOTP) 無効</span>';
      document.getElementById('adm-req-auth').checked = Boolean(adminDraft.requireAppAuth); document.getElementById('adm-new-admin-user').value = adminDraft.adminUsername || 'admin';
    }

    function clampDayInput(el, fillDefault = false) { const raw = el.value.replace(/[^\d]/g, ''); if (raw === '') { el.value = fillDefault ? '1' : ''; return; } let num = Math.floor(Number(raw)); if (num > 31) num = 31; if (num < 1 && fillDefault) num = 1; el.value = num >= 1 ? String(num) : ''; }
    function addMasterTag(key, inputId) {
      const inp = document.getElementById(inputId);
      const val = (inp ? inp.value : '').trim();
      if (!val) return showToast('追加する項目名を入力してください');
      if (!adminDraft) return showToast('管理設定が読み込まれていません。管理画面を開き直してください');
      if (!Array.isArray(adminDraft[key])) adminDraft[key] = [];
      if (!adminDraft[key].includes(val)) {
        adminDraft[key].push(val);
        showToast(`「${val}」を追加しました（「基本・マスタ設定を保存」で確定）`);
      } else {
        showToast(`「${val}」はすでに登録されています`);
      }
      if (inp) inp.value = '';
      renderAdminForm();
    }
    function removeMasterTag(key, idx) {
      if (!adminDraft || !Array.isArray(adminDraft[key])) return showToast('管理設定が読み込まれていません');
      if (adminDraft[key].length <= 1) return showToast('最低1項目は必要です');
      const removed = adminDraft[key].splice(idx, 1);
      renderAdminForm();
      showToast(`「${removed[0]}」を削除しました（「基本・マスタ設定を保存」で確定）`);
    }

    async function saveAdminSettings() {
      if (!adminDraft) return;
      for (const u of adminDraft.users || []) { if (!u.name || !u.name.trim()) return showToast('アカウント名が空のユーザーがあります'); if (u.password && u.password.trim().length < minPasswordLength) return showToast(`ユーザー「${u.name}」の新しいパスワードは${minPasswordLength}文字以上にしてください`); }
      const res = await apiFetch('/api/admin/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ users: adminDraft.users, payers: adminDraft.payers, defaultPayer: document.getElementById('adm-def-payer').value, storages: adminDraft.storages, categories: adminDraft.categories, incomeCategories: adminDraft.incomeCategories, paymentMethods: adminDraft.paymentMethods, defaultPayment: document.getElementById('adm-def-payment').value, defaultTaxType: document.getElementById('adm-def-tax').value, autoUpdateBarcodeOnSave: document.getElementById('adm-auto-barcode').checked, ocrEngine: document.getElementById('adm-ocr-engine').value, ocrModelId: document.getElementById('adm-ocr-model-select')?.value || adminDraft.ocrModelId || '', ocrMaxSide: Number(document.getElementById('adm-ocr-maxside').value) || 1260, ocrAutoRun: document.getElementById('adm-ocr-autorun').checked }) });
      const json = await res.json(); if (!res.ok) return showToast(json.error || '設定の保存に失敗しました');
      userSettingsDraft = null;
      await loadSettings(); await loadAdminDetails(); renderAll(); showToast('設定を保存しました');
    }

    async function addAdminBarcode() {
      const codeEl = document.getElementById('adm-jan-code'), nameEl = document.getElementById('adm-jan-name'), priceEl = document.getElementById('adm-jan-price'), daysEl = document.getElementById('adm-jan-days'), janCode = codeEl.value.trim(), name = nameEl.value.trim();
      if (!janCode || !name) return showToast('JANコードと商品名を入力してください');
      const res = await apiFetch('/api/barcodes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ janCode, name, unitPrice: Math.max(0, Number(priceEl.value) || 0), category: document.getElementById('adm-jan-cat').value, storage: document.getElementById('adm-jan-stor').value, taxMode: document.getElementById('adm-jan-tax').value, shelfDays: daysEl.value.trim() === '' ? null : Number(daysEl.value) }) });
      const json = await res.json(); if (!res.ok) return showToast(json.error || 'JANマスタの登録に失敗しました');
      codeEl.value = ''; nameEl.value = ''; priceEl.value = ''; daysEl.value = ''; await loadAdminDetails(); showToast(`JAN(${janCode}) を登録・更新しました`);
    }

    async function deleteBarcode(code) { if (!(await showConfirmDialog(`JAN(${code}) を削除しますか？`, 'JANマスタ削除', '削除する'))) return; await apiFetch(`/api/barcodes/${encodeURIComponent(code)}`, { method: 'DELETE' }); await loadAdminDetails(); showToast('JANコードを削除しました'); }

    async function mergeStores() {
      const fromStore = document.getElementById('adm-merge-from').value, toStore = document.getElementById('adm-merge-to').value.trim();
      if (!fromStore || !toStore) return showToast('統合元と統合先の店舗名を指定してください');
      if (!(await showConfirmDialog(`「${fromStore}」のレシートをすべて「${toStore}」に統合しますか？`, '店舗名の統合', '統合する'))) return;
      const res = await apiFetch('/api/admin/merge-stores', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fromStore, toStore }) });
      const json = await res.json(); if (!res.ok) return showToast(json.error || '統合に失敗しました');
      document.getElementById('adm-merge-to').value = ''; await loadAdminDetails(); showToast(`${json.updated}件のレシートの店舗名を統合しました`);
    }

    async function mergeItems() {
      const fromName = document.getElementById('adm-item-merge-from').value, toName = document.getElementById('adm-item-merge-to').value.trim();
      if (!fromName || !toName) return showToast('統合元と統合先の商品名を指定してください');
      if (!(await showConfirmDialog(`「${fromName}」の履歴をすべて「${toName}」に統合しますか？`, '商品名の統合', '統合する'))) return;
      const res = await apiFetch('/api/admin/merge-items', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ fromName, toName }) });
      const json = await res.json(); if (!res.ok) return showToast(json.error || '統合に失敗しました');
      document.getElementById('adm-item-merge-to').value = ''; await loadAdminDetails(); showToast(`${json.updated}件の商品履歴を統合しました`);
    }

    async function cleanupUnusedImages() { const res = await apiFetch('/api/admin/cleanup-images', { method: 'POST' }); const json = await res.json(); if (!res.ok) return showToast('クリーンアップに失敗しました'); await loadAdminDetails(); showToast(`${json.deleted}件の未使用画像を削除しました`); }

    async function saveAuthSettings() {
      const requireAppAuth = document.getElementById('adm-req-auth').checked, res = await apiFetch('/api/admin/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requireAppAuth }) });
      if (!res.ok) return showToast('認証設定の保存に失敗しました');
      authRequired = requireAppAuth; document.getElementById('header-logout-btn').style.display = authRequired ? 'inline-block' : 'none'; document.getElementById('sidebar-logout-btn').style.display = authRequired ? 'block' : 'none'; showToast('Webログイン認証設定を保存しました');
    }

    async function changeAdminPassword() {
      const adminUsername = document.getElementById('adm-new-admin-user').value.trim(), pw = document.getElementById('adm-new-pw').value.trim(), payload = {};
      if (adminUsername) payload.adminUsername = adminUsername;
      if (pw) { if (pw.length < minPasswordLength) return showToast(`${minPasswordLength}文字以上のパスワードを入力してください`); payload.newAdminPassword = pw; }
      if (!payload.adminUsername && !payload.newAdminPassword) return showToast('変更するユーザー名またはパスワードを入力してください');
      const res = await apiFetch('/api/admin/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      if (!res.ok) return showToast('管理者認証情報の変更に失敗しました');
      document.getElementById('adm-new-pw').value = ''; renderPasswordStrengthMeter('', 'adm-pw-strength-meter');
      await loadSettings(); showToast('管理者ユーザー名・パスワードを更新しました');
    }

    async function revokeAllSessionsNow() {
      const reauth = await showReauthDialog('全ユーザーの既存ログインセッションを一斉無効化します。（現在ログイン中の端末も再ログインが必要になります）', '全セッション強制無効化の再認証', '強制無効化する');
      if (!reauth) return;
      const res = await apiFetch('/api/admin/revoke-sessions', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminPassword: reauth.adminPassword, reason: reauth.reason }) });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) return showToast(json.error || 'セッション無効化に失敗しました');
      showToast('全セッションを無効化しました。再ログインしてください。'); await initApp();
    }

    function filterByExportScope(dateStr, scope) {
      if (!dateStr) return false;
      if (scope === 'year') return dateStr.startsWith(selectedMonth.slice(0, 4));
      if (scope === 'month') return dateStr.startsWith(selectedMonth);
      return true;
    }

    function downloadBlob(blob, filename) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = filename; a.click(); URL.revokeObjectURL(a.href); }

    function exportCSV() {
      const scope = document.getElementById('exp-scope')?.value || 'all';
      const targetReceipts = receipts.filter((r) => filterByExportScope(r.date, scope));
      const targetIncomes = incomes.filter((inc) => filterByExportScope(inc.date, scope));
      const rows = [['区分', '日付', '店舗・支払元', '購入者・受取人', '支払方法', 'JANコード', '項目・商品名', '単価', '数量', '残数量', '金額(小計)', '商品税率', 'カテゴリ', '保管場所', '賞味期限', 'ステータス', '全体割引額', '全体割引理由', '還元pt', '税区分(内税/外税)', '8%対象額', '8%税額', '10%対象額', '10%税額', '保証期限', 'シリアル番号', 'メモ']];
      targetReceipts.forEach((r) => (r.items || []).forEach((it) => rows.push(['支出', r.date, r.store, r.payer || '自分', r.paymentMethod || '現金', it.janCode || '', it.name, it.unitPrice, it.qty, it.remainingQty ?? it.qty, calcItemSubtotal(it), it.taxMode, it.category, it.storage, it.expiryDate || '', it.status || 'active', r.overallDiscount || 0, r.overallDiscountReason || '', r.rewardPoints || 0, r.taxType || '内税', r.tax8Base ?? '', r.tax8Amount ?? '', r.tax10Base ?? '', r.tax10Amount ?? '', r.warrantyUntil || '', r.serialNumber || '', r.memo || ''])));
      targetIncomes.forEach((inc) => rows.push(['収入', inc.date, inc.title, inc.receiver || '自分', '', '', inc.title, inc.amount, 1, 0, inc.amount, '', inc.category || '給与・バイト', '', '', '', '', '', 0, '', '', '', '', '', '', '', inc.memo || '']));
      downloadBlob(new Blob(['\uFEFF' + rows.map((r) => r.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(',')).join('\r\n')], { type: 'text/csv;charset=utf-8;' }), `household_${activeUserId}_${scope}_${todayStr()}.csv`);
    }

    function exportJSON() {
      const scope = document.getElementById('exp-scope')?.value || 'all';
      const payload = {
        exportedAt: new Date().toISOString(),
        userId: activeUserId,
        scope,
        receipts: receipts.filter((r) => filterByExportScope(r.date, scope)),
        incomes: incomes.filter((inc) => filterByExportScope(inc.date, scope)),
        stocks: stockList,
        goals: goalsList
      };
      downloadBlob(new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' }), `household_backup_${activeUserId}_${scope}_${todayStr()}.json`);
    }

    function previewJSONImport(event) {
      const file = event.target.files[0], box = document.getElementById('import-preview-box');
      if (!file) { pendingImportPayload = null; if (box) box.style.display = 'none'; return; }
      const reader = new FileReader();
      reader.onload = async () => {
        try {
          const parsed = JSON.parse(String(reader.result || '')), mode = document.getElementById('import-mode').value;
          const dryRes = await apiFetch('/api/import/dry-run', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data: parsed }) });
          const dry = await dryRes.json();
          if (!dryRes.ok) throw new Error(dry.error || 'invalid');
          const curUserObj = (appSettings.users || []).find((u) => u.id === activeUserId);
          pendingImportPayload = { mode, data: parsed };
          if (box) {
            const dupWarn = dry.likelyDuplicates > 0 ? `<div style="color:#b45309; font-weight:700; margin-top:4px;">⚠️ 同日・同店舗・同合計の重複疑い: ${dry.likelyDuplicates}件</div>` : '';
            const unknownWarn = (dry.unknownCategories.length > 0 || dry.unknownPayments.length > 0)
              ? `<div style="color:#b45309; margin-top:4px;">※ 未登録マスタ（取込時に既定値へ自動補正）: ${[...dry.unknownCategories, ...dry.unknownPayments].map(esc).join('、')}</div>`
              : '';
            box.style.display = 'block';
            box.innerHTML = `<div style="margin-bottom:6px;"><strong>📥 ドライラン検証・取込プレビュー</strong><br>対象ユーザー: <strong>${esc(curUserObj ? `${curUserObj.name} (${activeUserId})` : activeUserId)}</strong> ／ モード: <strong>${mode === 'overwrite' ? '上書き' : 'マージ'}</strong><br>レシート: <strong>${dry.validReceipts}件</strong>（新規 ${dry.newReceipts}件 / 更新 ${dry.updateReceipts}件）<br>収入: <strong>${dry.incomesCount}件</strong> / ストック: <strong>${dry.stocksCount}件</strong> / 目標: <strong>${dry.goalsCount}件</strong>${dupWarn}${unknownWarn}</div><div style="display:flex; gap:6px;"><button type="button" class="btn btn-primary btn-sm" onclick="confirmPendingImport()">この内容で取り込む</button><button type="button" class="btn btn-outline btn-sm" onclick="cancelPendingImport()">キャンセル</button></div>`;
          }
        } catch (e) { pendingImportPayload = null; if (box) box.style.display = 'none'; showToast(e.message || 'JSONファイルの検証に失敗しました'); }
      };
      reader.readAsText(file);
    }

    async function confirmPendingImport() { if (!pendingImportPayload) return; const res = await apiFetch('/api/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pendingImportPayload) }); if (!res.ok) return showToast('復元に失敗しました'); cancelPendingImport(); await loadAllData(); showToast('JSONデータを復元しました'); }
    function cancelPendingImport() { pendingImportPayload = null; const inp = document.getElementById('import-file'); if (inp) inp.value = ''; const box = document.getElementById('import-preview-box'); if (box) { box.style.display = 'none'; box.innerHTML = ''; } }
    async function runServerBackup() { const res = await apiFetch('/api/admin/backup', { method: 'POST' }); const json = await res.json(); if (res.ok) { showToast(`保存＆自動検証完了: ${json.filename}`); await loadAdminDetails(); } else showToast(json.error || 'バックアップ失敗'); }

    async function resetAllData() {
      const reauth = await showReauthDialog('選択中ユーザーの全レシート・全収入データを削除します。（削除前に自動スナップショットが退避されます）', '全データ削除の管理者再認証', 'すべて削除する');
      if (!reauth) return;
      const res = await apiFetch('/api/receipts', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ adminPassword: reauth.adminPassword, reason: reauth.reason }) });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) return showToast(json.error || '全データ削除に失敗しました');
      await loadAllData(); showToast('全データを削除しました（事前スナップショット保存済）');
    }

    // --- 横断クイック検索（Ctrl+K） ---
    function openQuickSearchModal() {
      const m = document.getElementById('quick-search-modal'), inp = document.getElementById('quick-search-input');
      if (!m || !inp) return;
      m.classList.add('open'); inp.value = ''; renderQuickSearchResults();
      setTimeout(() => inp.focus(), 40);
    }
    function closeQuickSearchModal() { const m = document.getElementById('quick-search-modal'); if (m) m.classList.remove('open'); }
    function jumpQuickSearch(kind, id) {
      closeQuickSearchModal();
      if (kind === 'receipt') openReceiptDetailModal(id);
      else if (kind === 'income') switchTab('history');
      else if (kind === 'shopping') switchTab('shopping');
      else if (kind === 'stock') { switchTab('expiry'); if (typeof switchExpirySubMode === 'function') switchExpirySubMode('stock'); }
      else if (kind === 'expiry') switchTab('expiry');
    }
    function renderQuickSearchResults() {
      const el = document.getElementById('quick-search-results'), q = String(document.getElementById('quick-search-input')?.value || '').trim().toLowerCase();
      if (!el) return;
      if (!q) { el.innerHTML = '<p style="color:var(--muted); font-size:0.84rem; margin:4px 0;">キーワードを入力すると、レシート・収入・買物リスト・在庫・期限食材をまとめて検索します。</p>'; return; }
      const hits = [];
      receipts.forEach((r) => {
        const hay = `${r.store || ''} ${r.memo || ''} ${(r.items || []).map((i) => `${i.name || ''} ${i.janCode || ''}`).join(' ')}`.toLowerCase();
        if (hay.includes(q)) hits.push({ kind: 'receipt', id: r.id, badge: 'レシート', cls: 'badge-blue', title: `${r.store}（${r.date}）`, sub: (r.items || []).map((i) => i.name).slice(0, 4).join('・'), right: yen(getReceiptTotal(r)) });
      });
      incomes.forEach((inc) => {
        if (`${inc.title || ''} ${inc.category || ''} ${inc.memo || ''}`.toLowerCase().includes(q)) hits.push({ kind: 'income', id: inc.id, badge: '収入', cls: 'badge-ok', title: `${inc.title}（${inc.date}）`, sub: inc.category || '', right: `+${yen(inc.amount)}` });
      });
      shoppingList.forEach((s) => {
        if (`${s.name || ''} ${s.note || ''}`.toLowerCase().includes(q)) hits.push({ kind: 'shopping', id: s.id, badge: '買物', cls: 'badge-warn', title: s.name, sub: s.checked ? '購入済み' : '未購入', right: `×${s.qty}` });
      });
      stockList.forEach((st) => {
        if (`${st.name || ''} ${st.category || ''}`.toLowerCase().includes(q)) hits.push({ kind: 'stock', id: st.id, badge: '在庫', cls: 'badge-purple', title: st.name, sub: st.category || '', right: `残 ${st.current_qty}/${st.min_qty}` });
      });
      receipts.forEach((r) => {
        if (r.isDraft) return;
        (r.items || []).forEach((it) => {
          if (it.expiryDate && (it.status || 'active') === 'active' && `${it.name || ''} ${it.storage || ''}`.toLowerCase().includes(q)) hits.push({ kind: 'expiry', id: it.id, badge: '期限', cls: 'badge-danger', title: it.name, sub: `${it.storage || '冷蔵'} / 期限 ${it.expiryDate}`, right: '' });
        });
      });
      if (hits.length === 0) { el.innerHTML = '<p style="color:var(--muted); font-size:0.84rem; margin:4px 0;">一致する項目はありませんでした。</p>'; return; }
      el.innerHTML = hits.slice(0, 30).map((h) => `<div class="line-row" style="padding:7px 6px; cursor:pointer; border-radius:6px;" onclick="jumpQuickSearch('${h.kind}','${esc(h.id)}')"><div><span class="badge ${h.cls}">${h.badge}</span> <strong>${esc(h.title)}</strong><div style="font-size:0.75rem; color:var(--muted);">${esc(h.sub)}</div></div><strong>${esc(h.right)}</strong></div>`).join('');
    }
    document.addEventListener('keydown', (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openQuickSearchModal(); }
      else if (e.key === 'Escape') closeQuickSearchModal();
    });

    initApp();
  