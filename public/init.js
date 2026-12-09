try {
  var t = localStorage.getItem('velox_ai_theme');
  if (t === 'light' || t === 'midnight' || t === 'dark') document.documentElement.dataset.theme = t;
  if (t !== 'light') document.documentElement.classList.add('dark');
} catch (e) {}
