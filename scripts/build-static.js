#!/usr/bin/env node
// Deploy only browser assets. Server code, credentials, archives and test dependencies stay out of Netlify's publish directory.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const root = path.resolve(__dirname, "..");
execFileSync(process.execPath, [path.join(__dirname, "generate-config.js")], {
  cwd: root,
  stdio: "inherit",
});
const target = path.join(root, ".netlify-dist");
fs.rmSync(target, { recursive: true, force: true });
fs.mkdirSync(target, { recursive: true });
const assets = [
  "index.html",
  "app-assets.js",
  "employee.html",
  "employee-portal.js",
  "employee-portal.css",
  "post-office.html",
  "post-office.css",
  "post-office-workspace.js",
  "post-office-model.js",
  "post-office-link.js",
  "post-office-crew.js",
  "post-office-crew.css",
  "post-office-weather.js",
  "tokens.css",
  "turnkey-interface.css",
  "redesign.css",
  "reference-shell.css",
  "reference-sales.css",
  "reference-leads.css",
  "auth-mfa.js",
  "auth-mfa.css",
  "reset-password.html",
  "reset-password.js",
  "reset-password.css",
  "workspace-cache.js",
  "workspace-view-state.js",
  "mobile-experience.css",
  "workspace-design.css",
  "onboarding.js",
  "workspace-help.js",
  "workspace-help.css",
  "mobile-experience.js",
  "session-flow.js",
  "workspace-controls.js",
  "workspace-experience.js",
  "workspace-experience.css",
  "settings-experience.js",
  "settings-experience.css",
  "sales-experience.css",
  "booking.html",
  "quote.html",
  "clarify.html",
  "measure.html",
  "measure.js",
  "measure.css",
  "measurement-editor.js",
  "extension-quote-link.js",
  "job-workspace.js",
  "post-job-checklist.js",
  "post-job-checklist.css",
  "job-workspace.css",
  "job-calendar.js",
  "job-calendar.css",
  "operations-workspace.js",
  "operations-workspace.css",
  "operations-bridge.js",
  "privacy.html",
  "404.html",
  "config.js",
  "pricing-engine.js",
  "cost-engine.js",
  "pricing-learning-engine.js",
  "pricing-learning-ui.js",
  "pricing-learning.css",
  "radar-view-cache.js",
  "ai-dashboard.js",
  "ai-dashboard.css",
  "radar-chat.js",
  "radar-chat.css",
  "radar-automations.js",
  "radar-automations.css",
  "sales-engine.js",
  "sales-metrics.js",
  "pipeline-model.js",
  "sales-platform.js",
  "lead-welcome.js",
  "lead-welcome.css",
  "lead-identity.js",
  "servicem8-pricing-view.js",
  "lead-answer-utils.js",
  "lead-request-view.js",
  "nova-lead-manager.js",
  "meta-import.js",
  "lead-priority.js",
  "measurement-import.js",
  "quote-workspace.js",
  "quote-intake-model.js",
  "lead-response-tracking.js",
  "lead-engagement.js",
  "quote-intake.js",
  "door-knock-quote.js",
  "quote-intake.css",
  "claude-connection.js",
  "claude-connection.css",
  "quote-workspace.css",
  "conversations.js",
  "conversations-bridge.js",
  "customer-conversations.js",
  "customer-conversations.css",
  "conversations.css",
  "servicem8-import.js",
  "marketing-analytics.js",
  "marketing-analytics.css",
  "sales-platform.css",
  "nova-lead-manager.css",
  "format-utils.js",
  "map-snapshot.js",
  "sw.js",
  "OneSignalSDKWorker.js",
  "manifest.webmanifest",
  "favicon.ico",
  "favicon-16.png",
  "favicon-32.png",
  "apple-touch-icon.png",
  "icon-192.png",
  "icon-512.png",
];
for (const name of assets)
  fs.copyFileSync(path.join(root, name), path.join(target, name));
fs.mkdirSync(path.join(target, 'chrome-extension'), {recursive:true});
fs.copyFileSync(path.join(root, 'chrome-extension/measurement.js'), path.join(target, 'chrome-extension/measurement.js'));
// geometry.js is the single source of truth for area/length/perimeter math,
// shared between the extension's content bridge (extension/geometry.js,
// imported there via chrome.runtime.getURL) and this site's own
// measure.html workspace (imported here as a normal same-origin module —
// no remote-hosted-code concern, this is just a website loading its own
// JS). Copied rather than duplicated so both ever have exactly one
// implementation to keep correct.
fs.copyFileSync(path.join(root, 'extension/geometry.js'), path.join(target, 'geometry.js'));
if (fs.existsSync(path.join(root, "assets")))
  fs.cpSync(path.join(root, "assets"), path.join(target, "assets"), {
    recursive: true,
  });
console.log("Prepared " + assets.length + " public assets in .netlify-dist");

// Offline caching is URL-based. A changed quote script must have a new URL
// in the freshly served HTML, not reuse yesterday's cached behaviour.
const indexPath = path.join(target, 'index.html');
let indexHtml = fs.readFileSync(indexPath, 'utf8');
// Defer classic scripts in their existing dependency order. Extract only the
// large application script; recovery redirects remain immediate and inline.
const {prepareAppShell,versionLocalAssets}=require('./prepare-app-shell.js');
const prepared=prepareAppShell(indexHtml,(name,code)=>{
  const file=path.join(target,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,code);
});
fs.writeFileSync(indexPath,versionLocalAssets(prepared.html,name=>{
 const file=path.resolve(target,name);if(!file.startsWith(target+path.sep)||!fs.existsSync(file))return null;
 return fs.readFileSync(file);
}));
