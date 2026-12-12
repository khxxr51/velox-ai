(function () {
  var params = new URLSearchParams(window.location.search);
  var token = params.get('token') || '';
  var msg = document.getElementById('msg');
  var formBox = document.getElementById('formBox');
  var successBox = document.getElementById('successBox');
  var invalidBox = document.getElementById('invalidBox');

  if (!token || token.length !== 64 || !/^[a-f0-9]{64}$/.test(token)) {
    formBox.classList.add('hidden');
    invalidBox.classList.remove('hidden');
    return;
  }

  function say(text, ok) { msg.textContent = text; msg.className = ok ? 'success' : 'error'; }

  document.getElementById('submitBtn').addEventListener('click', function () {
    var pw = document.getElementById('password').value;
    var pwc = document.getElementById('passwordConfirm').value;
    if (pw.length < 6 || pw.length > 200) { say('كلمة المرور يجب أن تكون بين 6 و200 حرف.', false); return; }
    if (pw !== pwc) { say('كلمتا المرور غير متطابقتين.', false); return; }
    if (/[\u0000-\u001f\u007f]/.test(pw)) { say('كلمة المرور تحتوي على أحرف غير مسموحة.', false); return; }

    var btn = document.getElementById('submitBtn');
    btn.disabled = true;
    say('جارٍ تحديث كلمة المرور...');

    fetch('/api/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token, password: pw })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (r.ok && d.ok) {
          formBox.classList.add('hidden');
          successBox.classList.remove('hidden');
        } else {
          say(d.error || 'تعذّر تحديث كلمة المرور.', false);
          btn.disabled = false;
        }
      });
    }).catch(function () {
      say('تعذّر الاتصال بالخادم. أعد المحاولة.', false);
      btn.disabled = false;
    });
  });
})();
