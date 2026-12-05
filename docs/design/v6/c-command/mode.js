// Light/dark toggle: flips data-mode and keeps it in the URL (?mode=dark|light).
document.querySelectorAll(".mode-toggle").forEach(function (b) {
  b.addEventListener("click", function () {
    var root = document.documentElement;
    var cur = root.dataset.mode || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    var next = cur === "dark" ? "light" : "dark";
    root.dataset.mode = next;
    var u = new URL(location.href); u.searchParams.set("mode", next); history.replaceState(null, "", u);
  });
});
