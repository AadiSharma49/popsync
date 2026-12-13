// Light / dark theme. Loaded in <head> so the page never flashes the wrong theme.
(() => {
  const KEY = 'popsync-theme';
  const root = document.documentElement;
  const media = matchMedia('(prefers-color-scheme: light)');
  const system = () => (media.matches ? 'light' : 'dark');

  function apply(theme) {
    root.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme === 'dark' ? '#0a0a0b' : '#ffffff';
  }

  apply(localStorage.getItem(KEY) || system());
  // follow the OS until the user picks a theme themselves
  media.addEventListener('change', () => !localStorage.getItem(KEY) && apply(system()));

  document.addEventListener('click', (e) => {
    if (!e.target.closest('[data-theme-toggle]')) return;
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem(KEY, next);
    apply(next);
  });
})();
