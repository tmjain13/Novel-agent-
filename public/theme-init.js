(function () {
  try {
    var theme = localStorage.getItem('novel_studio_theme');
    if (
      theme === 'dark' ||
      (!theme && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches)
    ) {
      document.documentElement.classList.add('dark');
    } else {
      document.documentElement.classList.remove('dark');
    }
  } catch (e) {
    // ignore storage access restrictions
  }
})();
