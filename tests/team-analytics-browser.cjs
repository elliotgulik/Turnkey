const { chromium } = require("playwright"),
  fs = require("node:fs"),
  path = require("node:path"),
  http = require("node:http"),
  assert = require("node:assert/strict");
(async () => {
  const server = http.createServer((req, res) => {
    const name =
      new URL(req.url, "http://localhost").pathname.replace(/^\//, "") ||
      "index.html";
    if (
      name.includes("..") ||
      ![".html", ".css", ".js", ".png", ".ico", ".webmanifest"].includes(
        path.extname(name),
      )
    ) {
      res.writeHead(404);
      return res.end();
    }
    const file = path.resolve(name);
    if (!file.startsWith(process.cwd() + path.sep)) {
      res.writeHead(404);
      return res.end();
    }
    fs.readFile(file, (err, data) => {
      if (err) {
        res.writeHead(404);
        return res.end();
      }
      res.setHeader(
        "Content-Type",
        { ".js": "text/javascript", ".css": "text/css", ".html": "text/html" }[
          path.extname(file)
        ] || "application/octet-stream",
      );
      res.end(data);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;
  const cached = path.join(
    require("node:os").homedir(),
    "Library/Caches/ms-playwright/chromium-1228/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
  );
  const browser = await chromium.launch({
    headless: true,
    ...(fs.existsSync(chromium.executablePath())
      ? {}
      : { executablePath: cached }),
  });
  const errors = [], pipelineScopeErrors = [];
  try {
    for (const viewport of [
      { width: 1440, height: 1000 },
      { width: 390, height: 844 },
    ]) {
      const context = await browser.newContext({
        viewport,
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      page.on("pageerror", (e) => errors.push(e.message));
      await page.route("**/*", (route) => {
        const url = route.request().url();
        if (url.startsWith(base)) {
          // This suite exercises sales-platform's Leads UI, before the Nova replacement.
          if (new URL(url).pathname === '/nova-lead-manager.js')
            return route.fulfill({ contentType: 'text/javascript', body: '' });
          if (new URL(url).pathname === "/config.js")
            return route.fulfill({
              contentType: "text/javascript",
              body: "window.TURNKEY_CONFIG={};",
            });
          return route.continue();
        }
        return route.fulfill({
          status: 200,
          contentType: "text/javascript",
          body: "",
        });
      });
      await page.goto(base + "/index.html");
      await page.waitForFunction(() => !!window.TK_SALES_PLATFORM && !!window.TK_PIPELINE && !!window.TK_QUOTE_WORKSPACE);
      await page.evaluate(() => {
        currentBusinessId='041e386f-beeb-4dd8-a515-e4293629a921';
        currentUserId=currentBusinessId;businessStateReady=true;
        const createdAt=Date.now()-86400000;
        records=[newRecord({id:1,name:'Analytics sample',createdAt,stage:'won',assignedSalespersonId:currentUserId,quoteSentAt:createdAt+60000,responseEvents:[{type:'contact_confirmed',at:createdAt+120000,by:'62d693be-7de7-45e4-a17c-d04057cd96f7'}]})];
        renderSales();
      });
      const content=await page.locator('#view-sales').innerText();
      assert.match(content,/Lead response performance/);assert.match(content,/Elliot \(combined accounts\)/);assert.match(content,/2.0 min/);assert.match(content,/Sales by assigned team member/);
      assert.deepEqual(errors,[]);console.log('PASS analytics '+viewport.width+'px');await context.close();
    }
  }finally{await browser.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1});
