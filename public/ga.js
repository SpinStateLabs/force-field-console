/* Google Analytics for the public marketing pages. Nothing is requested from Google until the visitor accepts. */
(function () {
  "use strict";
  var ID = "G-F2G1NSX5S5";
  var KEY = "analytics-consent";

  // Stays off until the page links a privacy notice that names Google Analytics.
  var notice = document.querySelector("a[data-analytics-privacy]");
  if (!notice) return;

  // Never on an address that carries anything but campaign tags (codes, session ids and tokens stay out).
  var campaign = /^utm_(source|medium|campaign|term|content|id)$/;
  var clean = location.hash.indexOf("=") === -1;
  new URLSearchParams(location.search).forEach(function (value, name) {
    if (!campaign.test(name)) clean = false;
  });
  if (!clean) return;

  var started = false;
  var box = null;

  function read() {
    try { return localStorage.getItem(KEY); } catch (e) { return null; }
  }

  function save(value) {
    try { localStorage.setItem(KEY, value); } catch (e) { /* asked again on the next page */ }
  }

  function gtag() { window.dataLayer.push(arguments); }

  function start() {
    window["ga-disable-" + ID] = false;
    if (started) { gtag("consent", "update", { analytics_storage: "granted" }); return; }
    started = true;
    window.dataLayer = window.dataLayer || [];
    gtag("consent", "default", {
      ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied", analytics_storage: "denied"
    });
    gtag("consent", "update", { analytics_storage: "granted" });
    gtag("js", new Date());
    var referrer = "";
    try { if (document.referrer) referrer = new URL(document.referrer).origin + "/"; } catch (e) { /* none */ }
    gtag("config", ID, {
      page_location: location.origin + location.pathname + location.search,
      page_referrer: referrer,
      cookie_domain: "none",
      allow_google_signals: false,
      allow_ad_personalization_signals: false
    });
    var script = document.createElement("script");
    script.async = true;
    script.src = "https://www.googletagmanager.com/gtag/js?id=" + ID;
    document.head.appendChild(script);
  }

  function stop() {
    window["ga-disable-" + ID] = true;
    if (started) gtag("consent", "update", { analytics_storage: "denied" });
    ["_ga", "_ga_" + ID.slice(2)].forEach(function (name) {
      document.cookie = name + "=; Max-Age=0; path=/";
    });
  }

  function button(label, value) {
    var b = document.createElement("button");
    b.type = "button";
    b.textContent = label;
    b.style.font = "inherit";
    b.style.padding = "6px 16px";
    b.style.cursor = "pointer";
    b.addEventListener("click", function () {
      save(value);
      box.remove();
      box = null;
      if (value === "granted") start(); else stop();
    });
    return b;
  }

  function ask() {
    if (box) return;
    box = document.createElement("div");
    box.setAttribute("role", "region");
    box.setAttribute("aria-label", "Analytics choice");
    var s = box.style;
    s.position = "fixed";
    s.left = s.right = s.bottom = "12px";
    s.zIndex = "1000";
    s.display = "flex";
    s.flexWrap = "wrap";
    s.gap = "12px";
    s.alignItems = "center";
    s.justifyContent = "center";
    s.padding = "12px 16px";
    s.background = "Canvas";
    s.color = "CanvasText";
    s.border = "1px solid GrayText";
    s.borderRadius = "8px";
    s.fontSize = "14px";
    var text = document.createElement("span");
    text.textContent = "May we use Google Analytics to count visits? Nothing is sent to Google unless you accept. ";
    var link = document.createElement("a");
    link.href = notice.getAttribute("href");
    link.textContent = "Privacy";
    link.style.color = "inherit";
    link.style.textDecoration = "underline";
    text.appendChild(link);
    box.appendChild(text);
    box.appendChild(button("Accept", "granted"));
    box.appendChild(button("Decline", "denied"));
    document.body.appendChild(box);
  }

  // Any element marked data-analytics-choice opens the choice again.
  document.addEventListener("click", function (event) {
    if (event.target.closest && event.target.closest("[data-analytics-choice]")) {
      event.preventDefault();
      ask();
    }
  });

  var choice = read();
  if (choice === "granted") start();
  else if (choice !== "denied") ask();
})();
