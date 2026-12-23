(function () {
  var ua = navigator.userAgent || "";
  var inApp = /musical_ly|tiktok|bytedance|instagram|fbav|fban|snapchat/i.test(ua);
  var mobile = /iphone|ipad|android/i.test(ua);
  var realBrowser = /safari\/|crios|fxios|edgios|chrome\//i.test(ua);
  var el = document.getElementById("inapp");
  if (!el) return;
  // Banner is visible by default in the HTML, so TikTok/in-app visitors
  // see it even if this script is blocked. Hide it only in a real browser.
  el.style.display = (inApp || (mobile && !realBrowser)) ? "block" : "none";
})();
