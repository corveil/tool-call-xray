/* ==========================================================================
   site.js — navigation, mobile menu, scroll reveal, section tracking
   ========================================================================== */
(function () {
  "use strict";

  /* ------------------------------------------- pricing pool detail tabs */
  var poolPanel = document.querySelector("[data-pool-panel]");
  if (poolPanel) {
    var poolTabs = Array.prototype.slice.call(poolPanel.querySelectorAll("[data-pool-tab]"));
    var poolViews = Array.prototype.slice.call(poolPanel.querySelectorAll("[data-pool-view]"));
    poolTabs.forEach(function (tab) {
      tab.addEventListener("click", function () {
        var selected = tab.getAttribute("data-pool-tab");
        poolTabs.forEach(function (candidate) {
          var active = candidate === tab;
          candidate.classList.toggle("is-active", active);
          candidate.setAttribute("aria-selected", active ? "true" : "false");
        });
        poolViews.forEach(function (view) {
          var active = view.getAttribute("data-pool-view") === selected;
          view.classList.toggle("is-active", active);
          view.hidden = !active;
        });
      });
    });
  }

  /* ---------------------------------------------- sticky nav background */
  var nav = document.querySelector(".nav");
  if (nav) {
    var onScroll = function () {
      nav.classList.toggle("is-stuck", window.scrollY > 12);
    };
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
  }

  /* ------------------------------------------ homepage exploration cue */
  var homeCue = document.querySelector(".home__cue");
  if (homeCue) {
    var updateHomeCue = function () {
      var fadeDistance = Math.max(120, window.innerHeight * 0.28);
      var opacity = Math.max(0, Math.min(1, 1 - window.scrollY / fadeDistance));
      homeCue.style.setProperty("--cue-opacity", opacity.toFixed(3));
      homeCue.style.pointerEvents = opacity < 0.08 ? "none" : "";
    };
    updateHomeCue();
    window.addEventListener("scroll", updateHomeCue, { passive: true });
    window.addEventListener("resize", updateHomeCue, { passive: true });
  }

  /* ------------------------------------------------- platform dropdown */
  var dropdowns = document.querySelectorAll(".dropdown");
  Array.prototype.forEach.call(dropdowns, function (dd) {
    var trigger = dd.querySelector(".dropdown__trigger");
    if (!trigger) return;

    var open = function (state) {
      dd.dataset.open = state ? "true" : "false";
      trigger.setAttribute("aria-expanded", state ? "true" : "false");
    };

    trigger.addEventListener("click", function (e) {
      e.stopPropagation();
      open(dd.dataset.open !== "true");
    });
    dd.addEventListener("mouseenter", function () { open(true); });
    dd.addEventListener("mouseleave", function () { open(false); });
    document.addEventListener("click", function () { open(false); });
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") open(false);
    });
  });

  /* ----------------------------------------------------- mobile menu */
  var toggle = document.querySelector(".nav__toggle");
  var menu = document.querySelector(".menu");
  if (toggle && menu) {
    menu.innerHTML = [
      '<button class="menu__close" type="button" aria-label="Close menu">×</button>',
      '<nav class="menu__nav" aria-label="Mobile">',
        '<div class="menu__platform">',
          '<p class="menu__label">Platform</p>',
          '<a class="menu__nested" href="/corvus">Corvus</a>',
          '<a class="menu__nested" href="/workforce">Workforce</a>',
          '<a class="menu__nested" href="/builder">Builder</a>',
          '<a class="menu__nested" href="/governance">AI Gateway</a>',
        '</div>',
        '<a href="/use-cases">Use Cases</a>',
        '<a href="/getting-started">Try Corveil</a>',
        '<a href="/company">Company</a>',
        '<a href="https://corveil.io/">Log In <span aria-hidden="true">↗</span></a>',
      '</nav>'
    ].join("");

    var backdrop = document.createElement("button");
    backdrop.className = "menu-backdrop";
    backdrop.type = "button";
    backdrop.setAttribute("aria-label", "Close menu");
    menu.parentNode.insertBefore(backdrop, menu);

    var setMenu = function (state) {
      document.body.classList.toggle("menu-open", state);
      toggle.setAttribute("aria-expanded", state ? "true" : "false");
      menu.setAttribute("aria-hidden", state ? "false" : "true");
    };
    toggle.addEventListener("click", function () {
      setMenu(!document.body.classList.contains("menu-open"));
    });
    menu.addEventListener("click", function (e) {
      if (e.target.closest("a")) setMenu(false);
      if (e.target.closest(".menu__close")) setMenu(false);
    });
    backdrop.addEventListener("click", function () { setMenu(false); });

    var touchStartX = 0;
    var touchStartY = 0;
    menu.addEventListener("touchstart", function (e) {
      if (!e.touches.length) return;
      touchStartX = e.touches[0].clientX;
      touchStartY = e.touches[0].clientY;
    }, { passive: true });
    menu.addEventListener("touchend", function (e) {
      if (!e.changedTouches.length) return;
      var dx = e.changedTouches[0].clientX - touchStartX;
      var dy = e.changedTouches[0].clientY - touchStartY;
      if (dx < -56 && Math.abs(dx) > Math.abs(dy)) setMenu(false);
    }, { passive: true });

    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape") setMenu(false);
    });
  }

  /* ------------------------------------------------------ scroll reveal */
  var revealables = document.querySelectorAll("[data-reveal]");
  if ("IntersectionObserver" in window && revealables.length) {
    var io = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          io.unobserve(entry.target);
        }
      });
    }, { rootMargin: "0px", threshold: 0.04 });

    Array.prototype.forEach.call(revealables, function (el) { io.observe(el); });
    requestAnimationFrame(function () {
      Array.prototype.forEach.call(revealables, function (el) {
        var rect = el.getBoundingClientRect();
        if (rect.top < window.innerHeight && rect.bottom > 0) {
          el.classList.add("is-visible");
          io.unobserve(el);
        }
      });
    });
  } else {
    Array.prototype.forEach.call(revealables, function (el) {
      el.classList.add("is-visible");
    });
  }

  /* --------------------------------------- sub-nav active section state */
  var subnav = document.querySelector(".subnav");
  if (subnav && "IntersectionObserver" in window) {
    var links = Array.prototype.slice.call(subnav.querySelectorAll("a[href^='#']"));
    var targets = links
      .map(function (a) { return document.getElementById(a.getAttribute("href").slice(1)); })
      .filter(Boolean);

    var spy = new IntersectionObserver(function (entries) {
      entries.forEach(function (entry) {
        if (!entry.isIntersecting) return;
        links.forEach(function (a) {
          a.classList.toggle("is-active", a.getAttribute("href") === "#" + entry.target.id);
        });
      });
    }, { rootMargin: "-40% 0px -55% 0px" });

    targets.forEach(function (t) { spy.observe(t); });
  }

  /* --------------------------------------------------- year in footer */
  var year = document.querySelector("[data-year]");
  if (year) year.textContent = new Date().getFullYear();

  /* ------------------------------------------- current page in the nav */
  var here = (location.pathname.replace(/\/+$/, "") || "/");
  Array.prototype.forEach.call(document.querySelectorAll(".nav a[href], .menu a[href]"), function (a) {
    var href = (a.getAttribute("href") || "").split("#")[0];
    if (href === here) a.setAttribute("aria-current", "page");
  });

  /* --------------------------------------- Try Corveil trial request */
  // HTMLFormElement.name is the form's own name attribute, not <input name="name">.
  // Read fields through the elements collection so that collision cannot empty
  // the trial request payload.
  function fieldValue(form, fieldName) {
    var el = form.elements.namedItem(fieldName);
    return (el && el.value || "").trim();
  }

  var waitlistForm = document.querySelector("[data-waitlist-form]");
  if (waitlistForm) {
    waitlistForm.addEventListener("submit", function (e) {
      e.preventDefault();
      var status = waitlistForm.querySelector(".form__status");
      var submit = waitlistForm.querySelector('button[type="submit"]');
      if (!status) return;
      var missing = Array.prototype.filter.call(
        waitlistForm.querySelectorAll("[required]"),
        function (el) { return !el.value.trim(); }
      );
      if (missing.length) {
        status.textContent = "Please complete the required fields.";
        status.style.color = "var(--pink-bright)";
        missing[0].focus();
        return;
      }
      var email = fieldValue(waitlistForm, "email");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        status.textContent = "Please enter a valid email address.";
        status.style.color = "var(--pink-bright)";
        var emailInput = waitlistForm.elements.namedItem("email");
        if (emailInput && emailInput.focus) emailInput.focus();
        return;
      }
      var honeypot = waitlistForm.querySelector('[name="company_url"]');
      var payload = {
        email: email,
        name: fieldValue(waitlistForm, "name"),
        company: fieldValue(waitlistForm, "company"),
        source: "getting-started",
        company_url: honeypot ? honeypot.value : ""
      };
      // `?ref=docs` on the link that brought the visitor here:
      // the docs' Try Corveil links carry it, so a trial request that started
      // in the docs can be counted. The server keeps only allowlisted values.
      var ref = "";
      try { ref = new URLSearchParams(window.location.search).get("ref") || ""; } catch (err) { ref = ""; }
      if (ref) payload.ref = ref;
      status.textContent = "Sending…";
      status.style.color = "var(--text-dim)";
      if (submit) submit.disabled = true;
      fetch("/api/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        status.textContent = "Thanks — we review requests in small batches and will email you when your workspace is ready.";
        status.style.color = "var(--text-dim)";
        if (typeof window.gtag === "function") {
          var gaParams = { source: "getting-started" };
          if (ref) gaParams.ref = ref;
          window.gtag("event", "waitlist_signup", gaParams);
        }
      }).catch(function () {
        status.textContent = "Something went wrong. Please try again.";
        status.style.color = "var(--pink-bright)";
        if (submit) submit.disabled = false;
      });
    });
  }
})();
