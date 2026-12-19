/* Campaign page helper.
 *
 * Every page under /c/<slug> loads this after site.js, and so do the
 * Tool-Call X-ray at /x-ray (data-campaign="x-ray"), the Halcyon chat page
 * at /halcyon (data-campaign="halcyon"), Record now, read later at
 * /record-now (data-campaign="pqc") and Spot the Agent Risk at
 * /review-bottleneck (data-campaign="review-bottleneck"). It does
 * five things:
 *
 * 1. track(event, props): sends one of the campaign GA4 events below, always
 *    with `campaign` set to the page's slug. Unknown event names are refused,
 *    so a typo can't create a new event in GA4 and /privacy stays a complete
 *    list. Pages call it as window.corveilCampaign.track(...) for the events
 *    only they know about (sim_used, quiz_complete).
 * 2. Wires the common events from markup, so a page needs no script for them:
 *      campaign_view   on load
 *      cta_click       click on [data-track-cta="<name>"]
 *      plan_click      click on [data-plan="<plan>"] (also selects the plan)
 *      video_play      first play of a <video data-track-video="<name>">
 *      form_start      once per page view, when the visitor first focuses,
 *                      clicks or types into a field of any
 *                      [data-campaign-form]; `form` is that form's id
 *      lead_submit     a successful [data-campaign-form] signup
 *      details_submit  a successful step 2 ([data-campaign-details]); `form`
 *                      is the step-2 form's id
 *    After a successful signup the form also gets a `campaign:lead` DOM event,
 *    so a page can show what comes next (a download, a booking step).
 * 3. Posts [data-campaign-form] to /api/waitlist with the campaign, the chosen
 *    plan, the UTM parameters and outreach `ref` from this page's URL, and any
 *    answers the page set with window.corveilCampaign.setAnswers({...}). A
 *    page with two signup forms names the form: setAnswers({...}, "<form id>")
 *    sets that form's answers only (the X-ray's report signup and its steps
 *    email). The success message is the form's data-success;
 *    when the server says it emailed the visitor ({emailed: true}), it is
 *    data-success-emailed instead, if the form has one, so a form never
 *    promises an email the server didn't send.
 * 4. Step 2. Step 1, the [data-campaign-form], asks for an
 *    email only, and sending it is the signup. A page's bigger ask (book a
 *    call, start the audit) is an optional second form,
 *      <form id="call-details" data-campaign-details="<step 1 form id>" hidden>
 *    which this script shows once step 1 succeeds and posts to
 *    /api/waitlist/details with the token step 1's response carried. The
 *    server adds those answers to the signup's Shell CRM card. Every named
 *    field is sent: `company` as the company, the rest as answers (checked
 *    boxes that share a name are joined). Success fires details_submit and a
 *    `campaign:details` DOM event on the form.
 *
 * form_start counts a focus only when the visitor moved it there (a click,
 * a tap or Tab), not when a page focuses the email field as its dialog
 * opens: that would count every dialog opened as a form started.
 *
 * 5. Sign-up attribution. When the visitor follows a link to Corveil's
 *    sign-up (a path of /ui/signup), it adds `campaign=<slug>` and the page
 *    URL's utm_source / utm_medium / utm_campaign / utm_content to it, so the
 *    trial they start records which campaign brought them. A parameter the
 *    link already sets is kept. It runs at click time, so the markup's hrefs
 *    stay exactly as written.
 *
 * The email address and other typed fields never go to GA4: track() forwards
 * only the label keys in PARAMS. Nothing is kept
 * in cookies or browser storage: attribution is read from the URL at submit.
 *
 * The page names its campaign with <body data-campaign="<slug>">.
 */
(function () {
  "use strict";

  var EVENTS = {
    campaign_view: true,
    cta_click: true,
    plan_click: true,
    sim_used: true,
    quiz_complete: true,
    video_play: true,
    form_start: true,
    lead_submit: true,
    details_submit: true,
    // Tool-Call X-ray (/x-ray) only: the visitor copied or downloaded the
    // generated patch, copied a finding as a ticket, downloaded the full
    // report (after signing up) or cleared the results.
    patch_copy: true,
    patch_download: true,
    ticket_copy: true,
    report_download: true,
    results_clear: true,
    // Halcyon (/halcyon) only: a chat message was sent (how it was written,
    // and which turn), and what the in-browser scan found in it, as a count
    // per category. Never the message.
    chat_send: true,
    leak_reveal: true,
    // Record now, read later (/record-now) only: Play was pressed, a run
    // reached Q-Day, the Classical / Hybrid toggle changed (each with `mode`),
    // and the calculator changed (`result` bucket and `preset` name, never the
    // slider values).
    pq_play: true,
    pq_finish: true,
    pq_mode: true,
    pq_calc: true,
    // Spot the Agent Risk (/review-bottleneck) only: the challenge started
    // (Start or Play again), a round ended (`result` caught or missed, and
    // `round`), the results opened (`score`, 0 to 3) and a results action was
    // clicked (`cta`). Never which lines were picked, nothing from the diffs.
    review_challenge_start: true,
    review_challenge_round_complete: true,
    review_challenge_complete: true,
    review_challenge_cta_click: true
  };
  // The only event parameters track() forwards, besides `campaign`. Each is
  // a label the page chose (which button, plan, video, demo, quiz or form) or a
  // quiz result the page computed (score, tier), never something the visitor
  // typed. Any other key, and any value that isn't a short string or a
  // number, is dropped, so a page can't hand GA4 an email or a quiz answer by
  // passing the wrong object.
  //
  // The X-ray adds only `patch` (which patch button was clicked) and
  // `sample` ("yes" when the scan was the sample X-ray). It
  // sends nothing about the scan or its results, so there is
  // no param here for a count, band, harness, category or exposure type.
  //
  // Halcyon adds `source` (typed, sample or file), `turn` (1, 2, ...) and one
  // leak_<category> count per kind of data its scanner found (halcyon-scan.js
  // CATEGORIES). A leak_ param is forwarded only as a number: it is a count
  // the page computed, never the text it came from.
  //
  // Record now, read later adds `mode` (classical or hybrid), `result` (margin,
  // exposed-1-5, exposed-6-10 or exposed-11-plus) and `preset` (chat, code,
  // customer, health or custom). The page computes each; none is a number
  // the visitor set.
  //
  // Spot the Agent Risk adds `round` (1, 2 or 3) and reuses `result` (caught
  // or missed), `score` and `cta`.
  var PARAMS = {
    cta: true, plan: true, video: true, sim: true, quiz: true, score: true, tier: true, form: true,
    patch: true, sample: true,
    source: true, turn: true,
    mode: true, result: true, preset: true,
    round: true,
    leak_email: true, leak_phone: true, leak_card: true, leak_ssn: true, leak_bank: true, leak_api_key: true,
    leak_password: true, leak_db_url: true, leak_token: true, leak_person: true
  };
  var PARAM_MAX = 60;
  var UTM_FIELDS = ["utm_source", "utm_medium", "utm_campaign", "utm_content"];

  var campaign = document.body ? document.body.getAttribute("data-campaign") || "" : "";
  var selectedPlan = "";
  var answers = null;
  // Answers for one form, by form id, when a page has more than one signup.
  var formAnswers = {};
  // Step 1's signup token and email, by step-1 form id, for its step 2.
  var signups = {};
  var DETAILS_TEXT_MAX = 200;

  function track(event, props) {
    if (!EVENTS[event]) {
      if (window.console) console.warn("[campaign] unknown event " + event);
      return false;
    }
    var params = {};
    if (props && typeof props === "object") {
      for (var k in PARAMS) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
        var v = props[k];
        if (k.indexOf("leak_") === 0) {
          if (typeof v === "number" && isFinite(v)) params[k] = v;
          continue;
        }
        if (typeof v === "string" && v.length <= PARAM_MAX) params[k] = v;
        else if (typeof v === "number" && isFinite(v)) params[k] = v;
      }
    }
    params.campaign = campaign;
    if (typeof window.gtag === "function") window.gtag("event", event, params);
    return true;
  }

  function setAnswers(obj, formId) {
    var value = obj && typeof obj === "object" ? obj : null;
    if (typeof formId === "string" && formId) formAnswers[formId] = value;
    else answers = value;
  }
  function answersFor(form) {
    if (form.id && Object.prototype.hasOwnProperty.call(formAnswers, form.id)) return formAnswers[form.id];
    return answers;
  }

  function selectPlan(plan) {
    selectedPlan = plan || "";
    Array.prototype.forEach.call(document.querySelectorAll("[data-plan]"), function (el) {
      el.setAttribute("aria-pressed", el.getAttribute("data-plan") === selectedPlan ? "true" : "false");
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-campaign-form] [name="plan"]'), function (el) {
      el.value = selectedPlan;
    });
  }

  function linkParams() {
    var out = {};
    var q;
    try {
      q = new URLSearchParams(window.location.search);
    } catch (e) {
      return out;
    }
    UTM_FIELDS.concat(["ref"]).forEach(function (key) {
      var v = q.get(key);
      if (v) out[key] = v;
    });
    return out;
  }

  // Adds the campaign and the page's UTMs to a link to Corveil's sign-up,
  // without overriding anything the link already carries.
  function addSignupAttribution(link) {
    var url;
    try {
      url = new URL(link.getAttribute("href"), window.location.href);
    } catch (e) {
      return;
    }
    if (url.pathname !== "/ui/signup") return;
    var params = linkParams();
    var changed = false;
    if (!url.searchParams.has("campaign")) {
      url.searchParams.set("campaign", campaign);
      changed = true;
    }
    UTM_FIELDS.forEach(function (key) {
      if (params[key] && !url.searchParams.has(key)) {
        url.searchParams.set(key, params[key]);
        changed = true;
      }
    });
    if (changed) link.setAttribute("href", url.toString());
  }

  window.corveilCampaign = {
    campaign: campaign,
    track: track,
    setAnswers: setAnswers,
    selectPlan: selectPlan
  };

  if (!campaign) return;

  track("campaign_view");

  document.addEventListener("click", function (e) {
    var target = e.target && e.target.closest ? e.target : null;
    if (!target) return;
    var plan = target.closest("[data-plan]");
    if (plan) {
      selectPlan(plan.getAttribute("data-plan"));
      track("plan_click", { plan: selectedPlan });
    }
    var cta = target.closest("[data-track-cta]");
    if (cta) track("cta_click", { cta: cta.getAttribute("data-track-cta") });
    var link = target.closest("a[href]");
    if (link) addSignupAttribution(link);
  });

  Array.prototype.forEach.call(document.querySelectorAll("video[data-track-video]"), function (v) {
    v.addEventListener("play", function onPlay() {
      v.removeEventListener("play", onPlay);
      track("video_play", { video: v.getAttribute("data-track-video") });
    });
  });

  // ---------- form_start ----------
  // A field is anything that takes an answer: an input, select or textarea
  // (not the honeypot) or a plan picker button. Close and submit buttons
  // aren't, so opening a dialog and closing it again starts nothing.
  var formStarted = false;
  var lastTabAt = 0;
  var TAB_FOCUS_MS = 1000;

  function startedField(target) {
    if (!target || !target.closest) return null;
    var form = target.closest("[data-campaign-form]");
    if (!form) return null;
    var field = target.closest("input, select, textarea, [data-plan], [data-pick]");
    if (!field || !form.contains(field)) return null;
    if (field.getAttribute("name") === "company_url" || field.type === "hidden") return null;
    return form;
  }

  function startForm(form) {
    if (formStarted || !form) return;
    formStarted = true;
    track("form_start", { form: form.id || "form" });
  }

  document.addEventListener("keydown", function (e) {
    if (e.key === "Tab") lastTabAt = Date.now();
  }, true);
  document.addEventListener("pointerdown", function (e) { startForm(startedField(e.target)); }, true);
  document.addEventListener("input", function (e) { startForm(startedField(e.target)); }, true);
  document.addEventListener("change", function (e) { startForm(startedField(e.target)); }, true);
  document.addEventListener("focusin", function (e) {
    if (Date.now() - lastTabAt > TAB_FOCUS_MS) return;
    startForm(startedField(e.target));
  }, true);

  // HTMLFormElement.name is the form's own name attribute, not
  // <input name="name">; read fields through the elements collection.
  function fieldValue(form, fieldName) {
    var el = form.elements.namedItem(fieldName);
    return (el && el.value || "").trim();
  }

  Array.prototype.forEach.call(document.querySelectorAll("[data-campaign-form]"), function (form) {
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var status = form.querySelector(".form__status");
      var submit = form.querySelector('button[type="submit"]');
      function say(text, isError) {
        if (!status) return;
        status.textContent = text;
        status.style.color = isError ? "var(--pink-bright)" : "var(--text-dim)";
      }
      var email = fieldValue(form, "email");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        say("Please enter a valid email address.", true);
        var emailInput = form.elements.namedItem("email");
        if (emailInput && emailInput.focus) emailInput.focus();
        return;
      }
      var honeypot = form.querySelector('[name="company_url"]');
      var payload = {
        email: email,
        source: "campaign",
        campaign: campaign,
        company_url: honeypot ? honeypot.value : ""
      };
      var name = fieldValue(form, "name");
      var company = fieldValue(form, "company");
      var plan = fieldValue(form, "plan") || selectedPlan;
      if (name) payload.name = name;
      if (company) payload.company = company;
      if (plan) payload.plan = plan;
      var formAnswersSet = answersFor(form);
      if (formAnswersSet) payload.answers = formAnswersSet;
      var params = linkParams();
      for (var k in params) payload[k] = params[k];

      say("Sending…", false);
      if (submit) submit.disabled = true;
      fetch("/api/waitlist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).then(function (res) {
        if (!res.ok) throw new Error("HTTP " + res.status);
        return res.json().catch(function () { return {}; });
      }).then(function (body) {
        var emailed = body && body.emailed === true && form.getAttribute("data-success-emailed");
        say(emailed || form.getAttribute("data-success") || "Thanks, you're on the list. We'll email you when it opens.", false);
        track("lead_submit", plan ? { plan: plan } : {});
        if (form.id && body && typeof body.signup === "string") {
          signups[form.id] = { token: body.signup, email: email };
          openDetails(form.id);
        }
        var lead;
        try {
          lead = new CustomEvent("campaign:lead", { bubbles: true, detail: { plan: plan, emailed: Boolean(body && body.emailed === true) } });
        } catch (err) {
          lead = null;
        }
        if (lead) form.dispatchEvent(lead);
      }).catch(function () {
        say("Something went wrong. Please try again.", true);
        if (submit) submit.disabled = false;
      });
    });
  });

  // ---------- step 2 ----------
  function detailsForms(step1Id) {
    return Array.prototype.filter.call(document.querySelectorAll("[data-campaign-details]"), function (f) {
      return f.getAttribute("data-campaign-details") === step1Id;
    });
  }

  // Shows step 2 for a new signup. A second signup from the same form (a
  // checkup retake) reopens it with the new token.
  function openDetails(step1Id) {
    detailsForms(step1Id).forEach(function (f) {
      f.hidden = false;
      var submit = f.querySelector('button[type="submit"]');
      if (submit) submit.disabled = false;
      var status = f.querySelector(".form__status");
      if (status) status.textContent = "";
    });
  }

  // Every named, enabled field: `company` alone, everything else as an
  // answer. Unchecked boxes and blank values are left out.
  function collectDetails(form) {
    var company = "";
    var out = {};
    Array.prototype.forEach.call(form.elements, function (el) {
      var key = el.name;
      if (!key || el.disabled || key === "company_url") return;
      if (el.type === "submit" || el.type === "button" || el.type === "reset") return;
      if ((el.type === "checkbox" || el.type === "radio") && !el.checked) return;
      var v = (el.value || "").trim().slice(0, DETAILS_TEXT_MAX);
      if (!v) return;
      if (key === "company") company = v;
      else if (el.type === "checkbox" && out[key]) out[key] = (out[key] + ", " + v).slice(0, DETAILS_TEXT_MAX);
      else out[key] = v;
    });
    return { company: company, answers: Object.keys(out).length ? out : null };
  }

  Array.prototype.forEach.call(document.querySelectorAll("[data-campaign-details]"), function (form) {
    form.addEventListener("submit", function (e) {
      e.preventDefault();
      var status = form.querySelector(".form__status");
      var submit = form.querySelector('button[type="submit"]');
      function say(text, isError) {
        if (!status) return;
        status.textContent = text;
        status.style.color = isError ? "var(--pink-bright)" : "var(--text-dim)";
      }
      var signup = signups[form.getAttribute("data-campaign-details")];
      if (!signup) {
        say("Please sign up with your email first.", true);
        return;
      }
      var details = collectDetails(form);
      var payload = { signup: signup.token, email: signup.email, campaign: campaign };
      if (details.company) payload.company = details.company;
      if (details.answers) payload.answers = details.answers;

      say("Sending…", false);
      if (submit) submit.disabled = true;
      fetch("/api/waitlist/details", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).then(function (res) {
        if (res.status === 400) {
          say("We couldn't add these answers to your signup. Email them to hello@corveil.com and we'll add them for you.", true);
          return;
        }
        if (!res.ok) throw new Error("HTTP " + res.status);
        say(form.getAttribute("data-success") || "Thanks, we've added that to your signup.", false);
        track("details_submit", { form: form.id || "details" });
        var done;
        try {
          done = new CustomEvent("campaign:details", { bubbles: true });
        } catch (err) {
          done = null;
        }
        if (done) form.dispatchEvent(done);
      }).catch(function () {
        say("Something went wrong. Please try again.", true);
        if (submit) submit.disabled = false;
      });
    });
  });
})();
