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
    var confirm = document.getElementById('confirmText').value.trim();
    if (confirm !== 'DELETE') { say('اكتب DELETE كما هي للتأكيد.', false); return; }
    if (!window.confirm('هل أنت متأكد؟ سيُحذف حسابك نهائياً ولا يمكن التراجع.')) return;

    var btn = document.getElementById('submitBtn');
    btn.disabled = true;
    say('جارٍ حذف الحساب...');

    fetch('/api/confirm-deletion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: token, confirm: 'DELETE' })
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) {
        if (r.ok && d.ok) {
          formBox.classList.add('hidden');
          successBox.classList.remove('hidden');
        } else {
          say(d.error || 'تعذّر حذف الحساب. أعد المحاولة.', false);
          btn.disabled = false;
        }
      });
    }).catch(function () {
      say('تعذّر الاتصال بالخادم. أعد المحاولة.', false);
      btn.disabled = false;
    });
  });
})();
