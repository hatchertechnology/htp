/* HTP real user monitoring. Measures page performance and script errors, and
   counts when a form is started or submitted. It does not read what a visitor
   types, and it records no session replay. */
(function () {
  'use strict';
  var API = __API__, KEY = __KEY__, WEBSITE = __WEBSITE_ID__, FQDN = __FQDN__, SDK = __SDK__, SRI = __SRI__;
  if (window.__htpRum) return;
  window.__htpRum = true;

  function label(form) {
    var id = form.getAttribute('id') || form.getAttribute('name');
    if (id) return String(id).slice(0, 100);
    var action = form.getAttribute('action');
    if (action) {
      try { return new URL(action, location.href).pathname.slice(0, 100); } catch (error) { /* fall through */ }
    }
    return 'form-' + Array.prototype.indexOf.call(document.forms, form);
  }

  function start() {
    var rum = window.O2_RUM;
    if (!rum || !rum.init) return;
    rum.init({
      clientToken: 'htp',
      applicationId: WEBSITE,
      site: API.replace(/^https?:\/\//, ''),
      service: FQDN,
      organizationIdentifier: 'default',
      apiVersion: 'v1',
      proxy: API + '/rum/i/' + KEY,
      sessionSampleRate: 100,
      sessionReplaySampleRate: 0,
      trackResources: false,
      trackLongTasks: true,
      trackUserInteractions: true,
      defaultPrivacyLevel: "mask"
    });

    var started = new WeakSet();
    function send(name, form) {
      try { rum.addAction(name, { form: label(form), path: location.pathname }); } catch (error) { /* never break the page */ }
    }
    document.addEventListener('focusin', function (event) {
      var target = event.target;
      var form = target && target.closest && target.closest('form');
      if (!form || started.has(form)) return;
      started.add(form);
      send('form_start', form);
    }, true);
    document.addEventListener('submit', function (event) {
      var form = event.target;
      if (form && form.tagName === 'FORM') send('form_submit', form);
    }, true);
  }

  var script = document.createElement('script');
  script.src = 'https://browsersdk.openobserve.ai/' + SDK + '/openobserve-rum-slim.js';
  script.async = true;
  script.integrity = SRI;
  script.crossOrigin = 'anonymous';
  script.onload = start;
  document.head.appendChild(script);
})();
