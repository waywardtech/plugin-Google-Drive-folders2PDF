"""Offline browser regression. Requires Python Playwright and Edge or Chrome (BROWSER_CHANNEL), no Google account."""
from pathlib import Path
import json
import os
import re
import struct
from playwright.sync_api import sync_playwright

repo_dir = Path(__file__).resolve().parent
url = repo_dir.joinpath('gdrive_pdf_generator.html').as_uri()


def new_offline_page(browser, errors):
    page = browser.new_page()
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.route("https://**/*", lambda route: route.abort())
    page.goto(url)
    return page


with sync_playwright() as pw:
    browser = pw.chromium.launch(channel=os.environ.get("BROWSER_CHANNEL", "msedge"), headless=True)
    try:
        errors = []
        page = new_offline_page(browser, errors)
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
        page.close()

        # --- Regression tests for review fixes (isolated pages) ---

        # 1. CSS .search spacing, clientIdInput label, and chip tooltip/aria-label
        p = new_offline_page(browser, errors)
        ui_check = p.evaluate("""() => {
          const srcMargin = getComputedStyle($('srcSearch')).marginBottom;
          const destMargin = getComputedStyle($('destSearch')).marginBottom;
          const hasLabel = !!document.querySelector('label[for="clientIdInput"]');
          S.selected.set('x', {id:'x', name:'Note.pdf', mimeType:'application/pdf', parentPath:[]});
          renderSelected();
          const chip = document.querySelector('#selList .chip');
          const rmBtn = chip.querySelector('button');
          return [
            $('srcSearch').classList.contains('search'),
            $('destSearch').classList.contains('search'),
            srcMargin,
            destMargin,
            hasLabel,
            chip.title,
            rmBtn.getAttribute('aria-label')
          ];
        }""")
        assert ui_check == [True, True, '10px', '10px', True, 'Note.pdf', 'Remove Note.pdf'], ui_check
        p.close()

        # 2. Accessible <dialog> modal: showModal, Escape dismiss, sync dest search pick, signOut/reset cleanup
        p = new_offline_page(browser, errors)
        p.evaluate("""() => {
          S.signedIn = true;
          listChildren = async () => [{id:'sub1', name:'Subfolder', mimeType:FOLDER}];
          searchDrive = async () => [{id:'fin', name:'Finance', mimeType:FOLDER, parentPath:['My Drive', 'Corp']}];
        }""")
        p.click('#chooseDest')
        assert p.evaluate("() => $('destModal').tagName === 'DIALOG' && $('destModal').open")
        p.keyboard.press('Escape')
        assert p.evaluate("() => !$('destModal').open")

        # Reopen, test synchronous row pick during search with zero extra getFolderChain calls
        p.click('#chooseDest')
        dest_pick = p.evaluate("""async () => {
          let chainCalls = 0;
          getFolderChain = async () => { chainCalls++; return []; };
          S.dest.query = 'Fin';
          await loadDest();
          document.querySelector('#destList .row').click();
          $('destConfirm').click();
          return [S.dest.id, S.dest.path, $('destPath').textContent, $('destModal').open, chainCalls];
        }""")
        assert dest_pick == ['fin', 'My Drive / Corp / Finance', 'My Drive / Corp / Finance', False, 0], dest_pick

        # Debounce timer cancelled when modal closes before 350ms, and signOut/resetAll close open modal
        p.click('#chooseDest')
        debounce_calls = p.evaluate("""async () => {
          let searches = 0;
          searchDrive = async () => { searches++; return []; };
          $('destSearch').value = 'abc';
          $('destSearch').dispatchEvent(new Event('input'));
          closeDest();
          await new Promise(r => setTimeout(r, 420));
          openDest();
          const openBeforeReset = $('destModal').open;
          resetAll();
          const openAfterReset = $('destModal').open;
          openDest();
          signOut();
          const openAfterSignOut = $('destModal').open;
          return [searches, openBeforeReset, openAfterReset, openAfterSignOut];
        }""")
        assert debounce_calls == [0, True, False, False], debounce_calls
        p.close()

        # 3. Auth lifecycle: GIS failure retry, stale initAuth race, granular scope, onToken/signOut race, ensureToken rejection, 401 auto-retry
        p = new_offline_page(browser, errors)
        auth_res = p.evaluate("""async () => {
          // 3a. GIS failure exposes Retry button, retry succeeds
          let gisCalls = 0, initCalls = [];
          waitForGis = async () => {
            gisCalls++;
            if (gisCalls === 1) throw new Error('Google sign-in script did not load');
            window.google = {
              accounts: {
                oauth2: {
                  initTokenClient: (cfg) => { initCalls.push(cfg.client_id); return { requestAccessToken: () => {} }; },
                  revoke: () => {}
                }
              }
            };
          };
          S.clientId = 'cid-1';
          await initAuth();
          const retryBtn = document.querySelector('#authBody button.primary');
          const retryText = retryBtn.textContent;
          const retryDisabled = retryBtn.disabled;
          await initAuth(true);
          const readyText = document.querySelector('#authBody button.primary').textContent;

          // 3b. Stale initAuth ignored after Change client ID, no false "Signed out." log
          let releaseGis;
          waitForGis = () => new Promise(r => { releaseGis = r; });
          $('log').replaceChildren();
          const staleInit = initAuth();
          document.querySelector('#authBody button.linkish').click();
          const logAfterChange = $('log').innerText;
          releaseGis();
          await staleInit;
          const initCountAfterStale = initCalls.length;

          // 3c. Granular consent rejecting missing Drive scope
          let revoked = [];
          window.google.accounts.oauth2.revoke = (t) => revoked.push(t);
          await onToken({ access_token: 'partial-tok', scope: 'openid email profile', expires_in: 3600 });
          const signedInPartial = S.signedIn;

          // 3d. onToken vs signOut race during userinfo fetch
          let releaseUserinfo;
          const origFetch = window.fetch;
          window.fetch = (u) => {
            if (String(u).includes('userinfo')) {
              return new Promise(r => {
                releaseUserinfo = () => r({ ok: true, json: async () => ({ email: 'a@b.com', name: 'A' }) });
              });
            }
            return origFetch(u);
          };
          const tokPromise = onToken({ access_token: 'good-tok', scope: DRIVE_SCOPE, expires_in: 3600 });
          signOut();
          releaseUserinfo();
          await tokPromise;
          const afterRace = [S.signedIn, S.user];

          // 3e. ensureToken rejects on signOut and signOut resets dest state
          S.signedIn = true;
          S.token = null; S.tokenExpiry = 0;
          S.tokenClient = { requestAccessToken: () => {} };
          S.dest.stack = [{ id: 'root', name: 'My Drive' }, { id: 'sec', name: 'Secret' }];
          S.dest.items = [{ id: 'c1', name: 'Child' }];
          $('destSearch').value = 'secret';
          const pendingTok = ensureToken();
          signOut();
          let pendingErr = null;
          try { await pendingTok; } catch (e) { pendingErr = e.message; }
          const destReset = [S.dest.stack.length, S.dest.items.length, $('destSearch').value];

          // 3f. api() retries once on 401 with refreshed token and does not loop on second 401
          S.signedIn = true;
          S.user = { email: 'u@example.com' };
          S.token = 'expired-tok';
          S.tokenExpiry = Date.now() + 60000;
          let refreshCount = 0;
          S.tokenClient = {
            requestAccessToken: () => {
              refreshCount++;
              onToken({ access_token: 'fresh-tok-' + refreshCount, scope: DRIVE_SCOPE, expires_in: 3600 });
            }
          };
          const seenAuth = [];
          window.fetch = async (u, opts) => {
            seenAuth.push(opts.headers.Authorization);
            if (opts.headers.Authorization === 'Bearer fresh-tok-1') {
              return { ok: true, status: 200, json: async () => ({ ok: true }) };
            }
            return { ok: false, status: 401, statusText: 'Unauthorized', json: async () => ({ error: { message: 'Invalid Credentials' } }) };
          };
          const ok401 = await (await api('https://example.test/ok')).json();
          // Persistent 401 stops after 1 retry
          let fail401Msg = null;
          S.token = 'bad-1'; S.tokenExpiry = Date.now() + 60000;
          try { await api('https://example.test/fail'); } catch (e) { fail401Msg = e.message; }
          window.fetch = origFetch;

          return {
            retryText, retryDisabled, readyText,
            logAfterChange, initCountAfterStale,
            revoked, signedInPartial, afterRace,
            pendingErr, destReset,
            ok401, seenAuth, fail401Msg
          };
        }""")
        assert auth_res['retryText'] == 'Retry Google sign-in' and auth_res['retryDisabled'] is False, auth_res
        assert auth_res['readyText'] == 'Sign in with Google', auth_res
        assert 'Signed out' not in auth_res['logAfterChange'], auth_res
        assert auth_res['initCountAfterStale'] == 1, auth_res
        assert auth_res['revoked'] == ['partial-tok', 'good-tok'] and auth_res['signedInPartial'] is False, auth_res
        assert auth_res['afterRace'] == [False, None], auth_res
        assert auth_res['pendingErr'] == 'Signed out', auth_res
        assert auth_res['destReset'] == [1, 0, ''], auth_res
        assert auth_res['ok401'] == {'ok': True}, auth_res
        assert auth_res['seenAuth'] == ['Bearer expired-tok', 'Bearer fresh-tok-1', 'Bearer bad-1', 'Bearer fresh-tok-2'], auth_res
        assert auth_res['fail401Msg'] == 'Invalid Credentials', auth_res
        p.close()

        # 4. uploadFile: multipart for small files, resumable for > 4 MB files
        p = new_offline_page(browser, errors)
        upload_res = p.evaluate("""async () => {
          ensureToken = async () => 'tok';
          const calls = [];
          window.fetch = async (u, opts) => {
            calls.push({
              url: String(u),
              method: opts.method,
              ct: opts.headers && opts.headers['Content-Type'],
              xct: opts.headers && opts.headers['X-Upload-Content-Type'],
              xlen: opts.headers && opts.headers['X-Upload-Content-Length'],
              bodyLen: opts.body && (opts.body.byteLength ?? opts.body.size ?? opts.body.length)
            });
            if (String(u).includes('uploadType=resumable')) {
              return { ok: true, status: 200, headers: new Headers({ Location: 'https://upload.test/session-1' }) };
            }
            if (String(u) === 'https://upload.test/session-1') {
              return { ok: true, status: 200, json: async () => ({ id: 'big-id', name: 'Big.pdf' }) };
            }
            return { ok: true, status: 200, json: async () => ({ id: 'small-id', name: 'Small.pdf' }) };
          };
          const small = await uploadFile('Small.pdf', new Uint8Array(128), 'p1');
          const bigBytes = new Uint8Array(MULTIPART_LIMIT + 1);
          const big = await uploadFile('Big.pdf', bigBytes, 'p1');
          // Resumable PUT failure surfaces Drive JSON error
          window.fetch = async (u) => {
            if (String(u).includes('uploadType=resumable')) {
              return { ok: true, status: 200, headers: new Headers({ Location: 'https://upload.test/session-fail' }) };
            }
            return { ok: false, status: 503, statusText: 'Unavailable', json: async () => ({ error: { message: 'Backend down' } }) };
          };
          let putErr = null;
          try { await uploadFile('Fail.pdf', bigBytes, 'p1'); } catch (e) { putErr = e.message; }
          return { small, big, calls, putErr };
        }""")
        assert upload_res['small'] == {'id': 'small-id', 'name': 'Small.pdf'}, upload_res
        assert upload_res['big'] == {'id': 'big-id', 'name': 'Big.pdf'}, upload_res
        assert len(upload_res['calls']) == 3, upload_res
        assert 'uploadType=multipart' in upload_res['calls'][0]['url'], upload_res
        assert 'uploadType=resumable' in upload_res['calls'][1]['url'], upload_res
        assert upload_res['calls'][1]['xct'] == 'application/pdf', upload_res
        assert upload_res['calls'][1]['xlen'] == str(4 * 1024 * 1024 + 1), upload_res
        assert upload_res['calls'][2]['url'] == 'https://upload.test/session-1' and upload_res['calls'][2]['method'] == 'PUT', upload_res
        assert upload_res['putErr'] == 'Backend down', upload_res
        p.close()

        # 5. Drive API escaping + getFolderChain non-poisoning, cycle protection, deduplication + navigation races
        p = new_offline_page(browser, errors)
        drive_res = p.evaluate("""async () => {
          // 5a. Escaping in listChildren and URL encoding in getFolderChain / trashFile / fetchSourceBytes
          const seenUrls = [];
          getJson = async (u) => {
            seenUrls.push(u);
            if (u.includes('/files?')) return { files: [] };
            return { id: 'x', name: 'X' };
          };
          await listChildren("a'b\\\\c");
          const listQ = new URL(seenUrls[0]).searchParams.get('q');

          const apiUrls = [];
          api = async (u) => {
            apiUrls.push(u);
            return { arrayBuffer: async () => new ArrayBuffer(0), json: async () => ({}) };
          };
          await trashFile('id/with?hash#1');
          await fetchSourceBytes({ id: 'doc/1#2' }, 'export');

          // 5b. Transient error does NOT poison S.pathCache
          let attempts = 0;
          getJson = async (u) => {
            attempts++;
            if (attempts === 1) throw new Error('temporary 500');
            return { id: 'f1', name: 'Recovered' };
          };
          const firstTry = await getFolderChain('f1');
          const secondTry = await getFolderChain('f1');

          // 5c. Cycle protection stops in 2 calls (not 41)
          let cycleCalls = 0;
          getJson = async (u) => {
            cycleCalls++;
            if (u.includes('/files/cycA?')) return { id: 'cycA', name: 'A', parents: ['cycB'] };
            return { id: 'cycB', name: 'B', parents: ['cycA'] };
          };
          const cyc = await getFolderChain('cycA');

          // 5d. Concurrent lookups for same folder deduplicated to 1 request
          let dedupCalls = 0;
          getJson = async () => {
            dedupCalls++;
            await new Promise(r => setTimeout(r, 10));
            return { id: 'sharedP', name: 'Shared' };
          };
          const [d1, d2, d3] = await Promise.all([
            getFolderChain('sharedP'), getFolderChain('sharedP'), getFolderChain('sharedP')
          ]);

          // 5e. openFromRow fallback stack on chain failure + stale openFromRow race guard
          S.signedIn = true;
          listChildren = async () => [];
          getFolderChain = async () => [];
          S.browse.query = 'q';
          await openFromRow({ id: 'fld9', name: 'Target', mimeType: FOLDER });
          const fallbackStack = S.browse.stack.map(c => c.id);

          let releaseSlow;
          getFolderChain = () => new Promise(r => { releaseSlow = () => r([{ id: 'root', name: 'My Drive' }, { id: 'stale', name: 'Stale' }]); });
          S.browse.query = 'q';
          const slowOpen = openFromRow({ id: 'stale', name: 'Stale', mimeType: FOLDER });
          // User navigates to My Drive breadcrumb before slow chain finishes
          document.querySelector('#srcCrumbs button').click();
          releaseSlow();
          await slowOpen;
          const afterStaleOpen = S.browse.stack.map(c => c.id);

          // 5f. Superseded loadBrowse error does not log noisy error
          $('log').replaceChildren();
          let rejectStaleBrowse;
          let browseCalls = 0;
          listChildren = () => {
            browseCalls++;
            if (browseCalls === 1) return new Promise((_, rej) => { rejectStaleBrowse = () => rej(new Error('stale failure')); });
            return Promise.resolve([]);
          };
          const firstBrowse = loadBrowse();
          const secondBrowse = loadBrowse();
          rejectStaleBrowse();
          await Promise.all([firstBrowse, secondBrowse]);
          const staleLog = $('log').innerText;

          // 5g. enterDest aborts if modal closed while getFolderChain is in-flight
          let releaseDestChain;
          getFolderChain = () => new Promise(r => { releaseDestChain = () => r([{ id: 'root', name: 'My Drive' }, { id: 'late', name: 'Late' }]); });
          openDest();
          S.dest.query = 'late';
          const slowDestEnter = enterDest({ id: 'late', name: 'Late', mimeType: FOLDER });
          closeDest();
          releaseDestChain();
          await slowDestEnter;
          const destAfterClose = S.dest.stack.map(c => c.id);

          return {
            listQ, apiUrls,
            firstTry, secondTry,
            cycleCalls, cycLen: cyc.length,
            dedupCalls, dedupEqual: d1[0].name === 'Shared' && d2[0].name === 'Shared' && d3[0].name === 'Shared',
            fallbackStack, afterStaleOpen, staleLog, destAfterClose
          };
        }""")
        assert drive_res['listQ'] == "'a\\'b\\\\c' in parents and trashed = false", drive_res
        assert 'id%2Fwith%3Fhash%231' in drive_res['apiUrls'][0], drive_res
        assert 'doc%2F1%232/export' in drive_res['apiUrls'][1], drive_res
        assert drive_res['firstTry'] == [] and drive_res['secondTry'] == [{'id': 'f1', 'name': 'Recovered'}], drive_res
        assert drive_res['cycleCalls'] == 2 and drive_res['cycLen'] == 2, drive_res
        assert drive_res['dedupCalls'] == 1 and drive_res['dedupEqual'] is True, drive_res
        assert drive_res['fallbackStack'] == ['root', 'fld9'], drive_res
        assert drive_res['afterStaleOpen'] == ['root'], drive_res
        assert 'stale failure' not in drive_res['staleLog'], drive_res
        assert drive_res['destAfterClose'] == ['root'], drive_res
        p.close()

        # 6. Cover page safe()/wrapText()/missing parentPath, stripExt/cleanName/outputName .pdf, splitVolumes, expandSelection shared visited, runJob auth lock + snapshot
        p = new_offline_page(browser, errors)
        pdf_res = p.evaluate("""async () => {
          // 6a. safe() normalizes NNBSP and control whitespace, keeps valid WinAnsi, replaces astral emoji once
          const tsSafe = safe('12/30/2026, 10:10:00\\u202FPM');
          const richSafe = safe('a\\tb\\nc\\rd — Bob’s “€50” 😀');
          const testDoc = await PDFDocument.create();
          const font = await testDoc.embedFont(StandardFonts.Helvetica);
          const widthOk = font.widthOfTextAtSize(richSafe, 12) > 0;
          const wrapped = wrapText('  hello   world  ', font, 12, 500);
          await addCover(testDoc, { name: richSafe, folder: 'Folder\\u202FA', type: 'PDF', pages: 1 });

          // 6b. stripExt preserves dots in Google Docs & extensionless PDFs; cleanName strips control chars
          const names = [
            stripExt('Dr. Jane Smith - Plan v1.2', 'export'),
            stripExt('2026.12 Report', 'pdf'),
            stripExt('Report.PDF', 'pdf'),
            stripExt('Photo.JPEG', 'jpg'),
            stripExt('Diagram.png', 'png'),
            stripExt('.pdf', 'pdf'),
            cleanName('a\\nb\\tc/d')
          ];

          // 6c. expandSelection shares visited set across overlapping selected folders
          const childCalls = [];
          listChildren = async (id) => {
            childCalls.push(id);
            if (id === 'parent') return [{ id: 'child', name: 'Child', mimeType: FOLDER }, { id: 'f1', name: 'One.pdf', mimeType: 'application/pdf' }];
            if (id === 'child') return [{ id: 'f2', name: 'Two.pdf', mimeType: 'application/pdf' }];
            return [];
          };
          S.selected.clear();
          S.selected.set('parent', { id: 'parent', name: 'Parent', mimeType: FOLDER, parentPath: [] });
          S.selected.set('child', { id: 'child', name: 'Child', mimeType: FOLDER, parentPath: ['Parent'] });
          const expanded = await expandSelection();

          // 6d. Multi-volume split (201 pages -> 2 volumes: _001 and _002)
          const big = await PDFDocument.create();
          for (let i = 0; i < 201; i++) big.addPage();
          const vols = await splitVolumes(big, 200);
          const volCounts = [];
          for (const v of vols) {
            const loaded = await PDFDocument.load(v.bytes);
            volCounts.push([v.suffix, loaded.getPageCount()]);
          }

          // 6e. outputName ending with .pdf does not produce .pdf.pdf; missing parentPath works; auth buttons disabled & selection snapshotted during runJob
          const src = await PDFDocument.create();
          src.addPage();
          const srcBytes = await src.save();
          fetchSourceBytes = async () => srcBytes;
          S.signedIn = true;
          S.clientId = 'cid';
          S.dest.id = 'dest1'; S.dest.path = 'Dest';
          renderAll();
          $('saveMode').value = 'drive';
          $('outputName').value = 'Binder.pdf';
          $('optConsolidate').checked = true;
          $('optCleanup').checked = false;
          S.selected.clear();
          S.selected.set('doc1', { id: 'doc1', name: 'Dr. Smith v1.2', mimeType: 'application/vnd.google-apps.document' });
          let disabledDuringRun = null;
          ensureToken = async () => {
            const btns = Array.from(document.querySelectorAll('#authBody button'));
            disabledDuringRun = btns.length >= 2 && btns.every(b => b.disabled);
            // Mutating S.selected during ensureToken must not drop already-started selection
            S.selected.clear();
            return 'tok';
          };
          const uploadedNames = [];
          uploadFile = async (name) => { uploadedNames.push(name); return { id: name }; };
          await runJob();
          const enabledAfterRun = Array.from(document.querySelectorAll('#authBody button')).every(b => !b.disabled);

          return {
            tsSafe, richSafe, widthOk, wrapped, names,
            childCalls, expandedIds: expanded.map(f => f.id),
            volCounts, disabledDuringRun, enabledAfterRun, uploadedNames
          };
        }""")
        assert pdf_res['tsSafe'] == '12/30/2026, 10:10:00 PM', pdf_res
        assert pdf_res['richSafe'] == 'a b c d — Bob’s “€50” ?', pdf_res
        assert pdf_res['widthOk'] is True, pdf_res
        assert pdf_res['wrapped'] == ['hello world'], pdf_res
        assert pdf_res['names'] == [
            'Dr. Jane Smith - Plan v1.2', '2026.12 Report', 'Report', 'Photo', 'Diagram', 'Untitled', 'a_b_c_d'
        ], pdf_res
        assert pdf_res['childCalls'] == ['parent', 'child'], pdf_res
        assert pdf_res['expandedIds'] == ['f2', 'f1'], pdf_res
        assert pdf_res['volCounts'] == [['_001', 200], ['_002', 1]], pdf_res
        assert pdf_res['disabledDuringRun'] is True and pdf_res['enabledAfterRun'] is True, pdf_res
        assert pdf_res['uploadedNames'] == ['Dr. Smith v1.2.pdf', 'Binder.pdf'], pdf_res
        p.close()

        # 7. Chrome Extension MV3 manifest, icons, CSP compliance, and chrome.identity.launchWebAuthFlow auth
        manifest = json.loads((repo_dir / 'manifest.json').read_text(encoding='utf-8'))
        assert manifest['manifest_version'] == 3, manifest
        assert 'identity' in manifest.get('permissions', []), manifest
        sw_path = repo_dir / manifest['background']['service_worker']
        assert sw_path.is_file(), sw_path
        for icon_map in (manifest['icons'], manifest['action']['default_icon']):
            for size_key, rel_path in icon_map.items():
                icon_file = repo_dir / rel_path
                assert icon_file.is_file(), icon_file
                raw = icon_file.read_bytes()
                assert raw[:8] == b'\x89PNG\r\n\x1a\n', icon_file
                w, h = struct.unpack('>II', raw[16:24])
                assert (w, h) == (int(size_key), int(size_key)), (rel_path, w, h)
        html_src = (repo_dir / 'gdrive_pdf_generator.html').read_text(encoding='utf-8')
        assert not re.search(r'<script(?![^>]*\bsrc=)[^>]*>', html_src, re.I), 'Inline <script> breaks MV3 CSP'
        assert not re.search(r'<script[^>]*\bsrc=["\']https?://', html_src, re.I), 'Remote <script> breaks MV3 CSP'

        p = new_offline_page(browser, errors)
        ext_res = p.evaluate("""async () => {
          const redirect = 'https://exttest123.chromiumapp.org/';
          const flowCalls = [];
          const revoked = [];
          const origFetch = window.fetch;
          window.fetch = async (u, opts) => {
            if (String(u).includes('oauth2.googleapis.com/revoke')) {
              revoked.push(opts && opts.body);
              return { ok: true, status: 200 };
            }
            if (String(u).includes('userinfo')) {
              return { ok: true, status: 200, json: async () => ({ email: 'ext@example.com', name: 'Ext User' }) };
            }
            return origFetch(u, opts);
          };
          let flowMode = 'ok';
          window.chrome = {
            identity: {
              getRedirectURL: () => redirect,
              launchWebAuthFlow: async ({ url: authUrl, interactive }) => {
                const parsed = new URL(authUrl);
                flowCalls.push({
                  interactive,
                  clientId: parsed.searchParams.get('client_id'),
                  redirectUri: parsed.searchParams.get('redirect_uri'),
                  responseType: parsed.searchParams.get('response_type'),
                  prompt: parsed.searchParams.get('prompt'),
                  state: parsed.searchParams.get('state')
                });
                const st = parsed.searchParams.get('state');
                if (flowMode === 'mismatch') {
                  return `${redirect}#access_token=bad&expires_in=3600&scope=${encodeURIComponent(DRIVE_SCOPE)}&state=wrong`;
                }
                if (flowMode === 'cancel') {
                  throw new Error('The user did not approve access.');
                }
                const tok = interactive ? 'ext-tok-1' : 'ext-tok-refreshed';
                return `${redirect}#access_token=${tok}&expires_in=3600&scope=${encodeURIComponent(DRIVE_SCOPE)}&state=${st}`;
              }
            }
          };
          listChildren = async () => [];
          renderAuth();
          const notesHasRedirect = document.querySelector('details.notes').textContent.includes(redirect);
          S.clientId = 'my-ext-client.apps.googleusercontent.com';
          await initAuth();
          const gisScripts = document.querySelectorAll('script[src*="accounts.google.com"]').length;
          const btnReady = document.querySelector('#authBody button.primary').textContent === 'Sign in with Google'
            && !document.querySelector('#authBody button.primary').disabled;

          // State mismatch rejected cleanly
          flowMode = 'mismatch';
          signIn();
          await new Promise(r => setTimeout(r, 20));
          const signedInAfterMismatch = S.signedIn;

          // Normal interactive sign-in succeeds
          flowMode = 'ok';
          signIn();
          await new Promise(r => setTimeout(r, 30));
          const afterSignIn = [S.signedIn, S.token, S.user && S.user.email];

          // Silent token refresh via ensureToken uses interactive: false and prompt=none
          S.token = null; S.tokenExpiry = 0;
          const refreshed = await ensureToken();

          // Cancel/error in silent refresh rejects ensureToken cleanly
          S.token = null; S.tokenExpiry = 0;
          flowMode = 'cancel';
          let cancelErr = null;
          try { await ensureToken(); } catch (e) { cancelErr = e.message; }

          // Sign out revokes token via oauth2.googleapis.com/revoke
          S.token = refreshed;
          signOut();
          await new Promise(r => setTimeout(r, 20));
          window.fetch = origFetch;
          return {
            notesHasRedirect, gisScripts, btnReady,
            signedInAfterMismatch, afterSignIn, refreshed,
            cancelErr, revoked, flowCalls
          };
        }""")
        assert ext_res['notesHasRedirect'] is True, ext_res
        assert ext_res['gisScripts'] == 0 and ext_res['btnReady'] is True, ext_res
        assert ext_res['signedInAfterMismatch'] is False, ext_res
        assert ext_res['afterSignIn'] == [True, 'ext-tok-1', 'ext@example.com'], ext_res
        assert ext_res['refreshed'] == 'ext-tok-refreshed', ext_res
        assert ext_res['cancelErr'] == 'The user did not approve access.', ext_res
        assert ext_res['revoked'] == ['token=ext-tok-refreshed'], ext_res
        assert ext_res['flowCalls'][1]['interactive'] is True and ext_res['flowCalls'][1]['prompt'] == 'consent', ext_res
        assert ext_res['flowCalls'][2]['interactive'] is False and ext_res['flowCalls'][2]['prompt'] == 'none', ext_res
        p.close()

        assert not errors, errors
        print("Offline rendering, controls, missing dependency, pagination, bounded lookups, partial cleanup, PDF readback, review fixes and MV3 extension checks passed")
    finally:
        browser.close()
