const el = document.getElementById('langSwitch');
const showEn = () => {
  document.querySelectorAll('.only-en').forEach(n => n.classList.add('show'));
  document.querySelectorAll('.only-ar').forEach(n => n.classList.add('hide'));
  el.textContent = 'العربية';
  el.title = 'Switch to Arabic';
};
const showAr = () => {
  document.querySelectorAll('.only-en').forEach(n => n.classList.remove('show'));
  document.querySelectorAll('.only-ar').forEach(n => n.classList.remove('hide'));
  el.textContent = 'English';
  el.title = 'Switch to English';
};
let en = false;
el.addEventListener('click', () => { en = !en; en ? showEn() : showAr(); });
