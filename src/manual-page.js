// 설명서 페이지: 화면 모드 선택 · 인쇄
(function () {
  var btns = document.querySelectorAll('#themeSeg button');
  function sync() {
    var t = document.documentElement.getAttribute('data-theme');
    btns.forEach(function (b) { b.setAttribute('aria-checked', String(b.dataset.theme === t)); });
  }
  btns.forEach(function (b) { b.addEventListener('click', function () { window.setAppTheme(b.dataset.theme); }); });
  window.addEventListener('themechange', sync);
  // 다른 탭(앱)에서 모드를 바꾸면 따라감
  window.addEventListener('storage', function (e) {
    if (e.key === 'img2dxf-theme' && e.newValue) { document.documentElement.setAttribute('data-theme', e.newValue); sync(); }
  });
  sync();
  document.getElementById('printBtn').addEventListener('click', function () { window.print(); });
})();
