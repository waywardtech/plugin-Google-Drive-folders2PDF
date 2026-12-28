"""Offline browser regression. Requires Python Playwright and Edge, no Google account."""
from pathlib import Path
import os
from playwright.sync_api import sync_playwright

url = Path(__file__).resolve().with_name('gdrive_pdf_generator.html').as_uri()
with sync_playwright() as pw:
    browser = pw.chromium.launch(channel=os.environ.get("BROWSER_CHANNEL", "msedge"), headless=True)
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
    result = page.evaluate("""async () => {
      const calls = [];
      getJson = async url => {
        const p = new URL(url).searchParams;
        calls.push([p.get('pageToken'), p.get('q').includes('mimeType')]);
        return p.has('pageToken') ? {files:[{id:'last'}]} : {files:[], nextPageToken:'page2'};
      };
      const found = await searchDrive('example', true);
      const children = await listChildren('folder');
      return [found.map(f=>f.id),children.map(f=>f.id),calls];
    }""")
    assert result == [['last'], ['last'], [[None, True], ['page2', True], [None, False], ['page2', False]]], result
    result = page.evaluate("""async () => {
      S.selected.clear();
      for (const name of ['Consolidated.pdf', 'Other.pdf']) {
        S.selected.set(name, {id:name,name,mimeType:'application/pdf',parentPath:[]});
      }
      const uploads = [], attempted = [];
      uploadFile = async name => {
        uploads.push(name);
        return {id:'generated-' + uploads.length};
      };
      trashFile = async id => {
        attempted.push(id);
        if (attempted.length === 2) throw Error('lost response');
      };
      await runJob();
      return [uploads,attempted,$('progText').textContent,$('log').innerText];
    }""")
    assert len(set(result[0])) == 3, result
    assert result[1:3] == [['generated-1','generated-2'], 'Cleanup incomplete'], result
    assert '1 of 2' in result[3] and 'lost response' in result[3], result
    assert page.evaluate("""async () => {
      getJson = async () => ({incompleteSearch:true,files:[]});
      try { await listChildren('folder'); return false; } catch { return true; }
    }""")
    assert page.evaluate("""async () => {
      getJson = async () => ({nextPageToken:'duplicate'});
      try { await listChildren('folder'); return false; }
      catch (e) { return e.message.includes('repeated'); }
    }""")
    result = page.evaluate("""async () => {
      const files = Array.from({length:117}, (_,id) => ({id,parents:[id]}));
      getJson = async url => new URL(url).searchParams.has('pageToken')
        ? {files:files.slice(100)} : {files:files.slice(0,100),nextPageToken:'next'};
      let active=0, peak=0;
      parentNames = async id => {
        peak = Math.max(++active, peak);
        await new Promise(resolve => setTimeout(resolve, 0));
        active--;
        return [id];
      };
      const all = await searchDrive('test', false);
      return [all.length,all.every((file,i)=>file.id===i && file.parentPath[0]===i),peak];
    }""")
    assert result == [117, True, 8], result
    page.route('**/pdf-lib-1.17.1.min.js', lambda r: r.abort())
    page.reload()
    assert 'library unavailable' in page.inner_text('#log')
    page.select_option('#saveMode','local')
    assert not page.is_visible('#destRow')
    assert not errors, errors
    browser.close()
    print("Offline rendering, controls, missing dependency, pagination, bounded lookups, partial cleanup and PDF readback passed")
