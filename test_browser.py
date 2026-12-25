"""Offline browser regression. Requires Python Playwright and Edge, no Google account."""
from pathlib import Path
from playwright.sync_api import sync_playwright

url = Path(__file__).resolve().with_name('gdrive_pdf_generator.html').as_uri()
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel="msedge", headless=True)
    page = browser.new_page()
    errors = []
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("https://**/*", lambda route: route.abort())
    page.goto(url)
    page.select_option("#saveMode", "local")
    assert not page.is_visible("#destRow")
    page.uncheck("#optConsolidate")
    assert page.is_disabled("#optCleanup")
    page.check("#optConsolidate")
    page.check("#optCleanup")
    page.evaluate("""async () => {
      const src = await PDFDocument.create();
      src.addPage();
      const bytes = await src.save();
      fetchSourceBytes = async () => bytes;
      S.selected.set('a', {id:'a', name:'Sample.pdf', mimeType:'application/pdf', parentPath:[]});
      HTMLAnchorElement.prototype.click = () => {};
      await runJob();
    }""")
    assert page.locator('#downloads a').count() == 1, page.inner_text("#log")
    assert page.evaluate("""async () => {
      const data = await (await fetch(document.querySelector('#downloads a').href)).arrayBuffer();
      const doc = await PDFDocument.load(data);
      return doc.getPageCount();
    }""") == 2
    page.click('#resetBtn')
    assert page.locator('#downloads a').count() == 0
    assert page.is_visible('#destRow')
    result = page.evaluate("""async () => {
      S.signedIn = true;
      S.dest.chosen = {id:'folder',path:['Folder']};
      confirmDest();
      ensureToken = async () => 'fake';
      const uploads = [], trash = [];
      uploadFile = async (name, bytes, folder) => {
        uploads.push([name,folder]);
        return {id:name};
      };
      trashFile = async id => trash.push(id);
      S.selected.set('a',{id:'a',name:'Test.pdf',mimeType:'application/pdf',parentPath:[]});
      S.selected.set('b',{id:'b',name:'Skip.txt',mimeType:'text/plain',parentPath:[]});
      $('optCleanup').checked = true;
      await runJob();
      return [uploads,trash,$('progText').textContent];
    }""")
    assert result == [[['Test.pdf','folder'],['Consolidated.pdf','folder']], [], 'Partial output'], result
    page.evaluate("async () => {S.selected.delete('a'); await runJob();}")
    assert page.inner_text('#progText') == 'Stopped'
    page.route('**/pdf-lib-1.17.1.min.js', lambda r: r.abort())
    page.reload()
    assert 'library unavailable' in page.inner_text('#log')
    page.select_option('#saveMode','local')
    assert not page.is_visible('#destRow')
    assert not errors, errors
    browser.close()
    print("Offline rendering, controls, missing dependency, partial cleanup and PDF readback passed")
