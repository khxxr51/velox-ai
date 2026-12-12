(function () {
  var msg = document.getElementById('msg');
  function say(text, ok) { msg.textContent = text; msg.style.color = ok ? '#34d399' : '#f87171'; }
  function api(path, opts) { return fetch(path, opts).then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, data: d }; }); }); }
  var accessToken = null;
  document.getElementById('loginBtn').addEventListener('click', function () {
    var name = document.getElementById('username').value.trim();
    var password = document.getElementById('password').value;
    if (!name || !password) { say('أدخل اسم المستخدم وكلمة المرور.'); return; }
    var email = name.indexOf('@') >= 0 ? name : name + '@veloxai.app';
    say('جارٍ تسجيل الدخول...');
    api('/api/auth', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'login', email: email, password: password }) }).then(function (res) {
      accessToken = res.data.access_token || (res.data.session && res.data.session.access_token);
      if (!accessToken) { say(res.data.error || 'تعذّر تسجيل الدخول. تحقق من البيانات.'); accessToken = null; return; }
      document.getElementById('loginBox').classList.add('hidden');
      document.getElementById('deleteBox').classList.remove('hidden');
      say('تم تسجيل الدخول. أدخل كلمة المرور وكلمة DELETE للتأكيد.', true);
    }).catch(function () { say('تعذّر الاتصال بالخادم.'); });
  });
  document.getElementById('deleteBtn').addEventListener('click', function () {
    var password = document.getElementById('confirmPassword').value;
    var confirm = document.getElementById('confirmText').value.trim();
    if (!accessToken) { say('سجّل الدخول أولاً.'); return; }
    if (confirm !== 'DELETE') { say('اكتب DELETE كما هي للتأكيد.'); return; }
    if (!window.confirm('حذف الحساب نهائياً؟ لا يمكن التراجع.')) return;
    say('جارٍ حذف الحساب...');
    api('/api/delete-account', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + accessToken }, body: JSON.stringify({ password: password, confirm: confirm }) }).then(function (res) {
      if (res.data && res.data.ok) { say('تم حذف حسابك وبياناتك نهائياً. شكراً لاستخدامك Velox AI.', true); accessToken = null; }
      else { say((res.data && res.data.error) || 'تعذّر حذف الحساب.'); }
    }).catch(function () { say('تعذّر الاتصال بالخادم.'); });
  });

  var recoveryMsg = document.getElementById('recoveryMsg');
  function sayRecovery(text, ok) { recoveryMsg.textContent = text; recoveryMsg.style.color = ok ? '#34d399' : '#f87171'; }
  function reqApi(path, body) {
    return fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, data: d }; }); });
  }
  document.getElementById('recoveryBtn').addEventListener('click', function () {
    var u = document.getElementById('recoveryUsername').value.trim();
    if (!u) { sayRecovery('أدخل اسم المستخدم.', false); return; }
    sayRecovery('جارٍ إرسال الرابط...');
    reqApi('/api/request-recovery', { username: u }).then(function (res) {
      sayRecovery(res.data.message || 'إذا كان الحساب موجوداً فستصلك رسالة بريد إلكتروني.', true);
    }).catch(function () { sayRecovery('تعذّر الاتصال بالخادم.', false); });
  });
  document.getElementById('deletionReqBtn').addEventListener('click', function () {
    var u = document.getElementById('recoveryUsername').value.trim();
    if (!u) { sayRecovery('أدخل اسم المستخدم.', false); return; }
    if (!window.confirm('سيُرسَل رابط حذف الحساب إلى بريدك الإلكتروني. متابعة؟')) return;
    sayRecovery('جارٍ إرسال رابط الحذف...');
    reqApi('/api/request-deletion', { username: u }).then(function (res) {
      sayRecovery(res.data.message || 'إذا كان الحساب موجوداً فستصلك رسالة بريد إلكتروني.', true);
    }).catch(function () { sayRecovery('تعذّر الاتصال بالخادم.', false); });
  });
})();
