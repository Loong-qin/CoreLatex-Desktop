// 首帧前应用外观偏好，避免深色/配色用户看到浅色闪烁。
(function () {
  try {
    var mode = localStorage.getItem('corelatex.theme') || 'light';
    if (mode === 'system') mode = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
    if (mode !== 'dark') mode = 'light';
    var root = document.documentElement;
    var desktop = root.classList.contains('desktop');
    var palette = desktop ? 'ink' : localStorage.getItem('corelatex.palette') || 'sage';
    if (desktop) {
      var glass = localStorage.getItem('corelatex.glass');
      root.dataset.glass = ['low', 'medium', 'high'].indexOf(glass) >= 0 ? glass : 'high';
    }
    if (['sage', 'mist', 'lilac', 'clay', 'teal', 'ink'].indexOf(palette) < 0) palette = 'sage';
    var bg = {
      'sage:light': '#f3f5f1', 'sage:dark': '#151a17',
      'mist:light': '#f2f4f8', 'mist:dark': '#141920',
      'lilac:light': '#f5f3f8', 'lilac:dark': '#191621',
      'clay:light': '#f7f4ef', 'clay:dark': '#1d1814',
      'teal:light': '#f1f5f4', 'teal:dark': '#131c1b',
      'ink:light': '#f4f5f7', 'ink:dark': '#17191d'
    }[palette + ':' + mode];
    root.classList.remove('light', 'dark');
    root.classList.add(mode);
    root.setAttribute('data-palette', palette);
    root.style.backgroundColor = bg;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', bg);
  } catch (e) { /* 存储不可用时保持默认浅色 */ }
})();
