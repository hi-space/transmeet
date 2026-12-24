"""Check native routing in the actual web UI with a WKScriptMessageHandlerWithReply fixture.

Serve `out/` locally. Set TRANSMEET_TEST_URL, TRANSMEET_TEST_API_ENDPOINT,
TRANSMEET_TEST_CLIENT_ID and TRANSMEET_TEST_USER_POOL_ID to match that build.
"""
import asyncio
import json
from urllib.parse import urlparse
from playwright.async_api import async_playwright, expect
from meeting_controls_browser import BASE, API, CLIENT_ID, SOCKET, token


async def run(browser):
    assert CLIENT_ID, 'Use an authenticated local build for the native fixture'
    ctx = await browser.new_context(viewport={'width': 390, 'height': 844})
    config = {'client': CLIENT_ID, 'id': token(), 'access': token(True)}
    await ctx.add_init_script('if(window === window.top){ delete Navigator.prototype.serviceWorker;' + SOCKET + '\n' + '''
      const cfg = CONFIG;
      const prefix = `CognitoIdentityServiceProvider.${cfg.client}`;
      localStorage.setItem(`${prefix}.LastAuthUser`, 'controls-test');
      for (const [k,v] of Object.entries({idToken:cfg.id,accessToken:cfg.access,refreshToken:'fixture',clockDrift:'0'}))
        localStorage.setItem(`${prefix}.controls-test.${k}`,v);
      window.nativeCalls = [];
      let state = {phase:'idle',meetingId:null};
      // Simulate native state surviving a web-content process reload.
      if (sessionStorage.getItem('recording')) state = {phase:'recording',meetingId:'m1'};
      window.webkit = {messageHandlers:{transmeetRecordingV1:{async postMessage(request) {
        if (!['stop','files','logout'].includes(request.action) && request.token !== cfg.id) throw Error('No ID token');
        const {action,meetingId,settings} = request; window.nativeCalls.push({action,meetingId,settings});
        if (action==='start') { state={phase:'recording',meetingId}; sessionStorage.setItem('recording','1'); }
        if (action==='stop') {
          sessionStorage.removeItem('recording');
          state={phase:'pending',meetingId,message:'아이폰에 보관했습니다.'};
          window.dispatchEvent(new CustomEvent('transmeet:native-recording',{detail:{state}}));
          throw Error('전송 확인 대기 중');
        }
        if (action==='retry') state={phase:'idle',meetingId:null};
        return state;
      }}}};
    '''.replace('CONFIG', json.dumps(config)) + '}')
    page = await ctx.new_page(); errors=[]
    page.on('pageerror', lambda error: errors.append(str(error)))
    m1 = {'meetingId':'m1','title':'iOS 회의','createdAt':'2026-12-14T00:00:00Z','messageCount':1}
    async def route_api(route):
        path=urlparse(route.request.url).path.removeprefix(urlparse(API).path)
        result = {'/meetings':[m1], '/meetings/m1':m1, '/meetings/m1/messages':{'messages':[]},
                  '/me/email':{'email':'test@example.com','status':'none'},'/me/summary-templates':{'templates':[]}}.get(path,{})
        if route.request.method=='POST' and path=='/meetings': result={**m1,'meetingId':'new'}
        await route.fulfill(json=result, headers={'Access-Control-Allow-Origin':'*','Access-Control-Allow-Headers':'*','Access-Control-Allow-Methods':'*'})
    await page.route(API+'/**', route_api)
    await page.route('https://cognito-idp.*.amazonaws.com/**', lambda route:route.fulfill(json={'Username':'controls-test','UserAttributes':[]}))
    await page.goto(BASE+'/?meeting=m1')
    await page.get_by_role('button',name='녹음 시작',exact=True).click()
    await expect(page.get_by_role('button',name='녹음 일시정지',exact=True)).to_be_visible()
    assert await page.evaluate("nativeCalls.filter(c=>c.action==='start' && c.meetingId==='m1' && c.settings.sourceLang).length") == 1
    await page.reload()
    await expect(page.get_by_role('button',name='녹음 일시정지',exact=True)).to_be_visible()
    assert not await page.evaluate("nativeCalls.some(c=>c.action==='start')")
    assert not await page.evaluate("__capturedStreams.length || __recordingRequests.some(r=>['sendAudio','startRecording'].includes(r.action))")
    # Logging out during a recording asks first, and cancelling keeps everything.
    await page.get_by_role('button',name='설정',exact=True).filter(visible=True).click()
    await page.get_by_role('button',name='로그아웃',exact=True).filter(visible=True).click()
    ask=page.get_by_role('dialog',name='녹음을 멈추고 로그아웃할까요?')
    await expect(ask.get_by_role('button',name='로그아웃',exact=True)).to_be_visible()
    await ask.get_by_role('button',name='취소',exact=True).click()
    await expect(ask).to_have_count(0)
    assert not await page.evaluate("nativeCalls.some(c=>c.action==='logout')")
    await page.get_by_role('button',name='회의 종료',exact=True).click()
    await page.get_by_role('alertdialog').get_by_role('button',name='종료',exact=True).click()
    retry=page.get_by_role('button', name='녹음 전송 재시도',exact=True)
    await expect(retry).to_be_visible()
    assert not await page.evaluate("__recordingRequests.some(r=>r.action==='endMeeting')")
    await retry.click()
    await expect(page.get_by_role('button',name='녹음 재개',exact=True)).to_be_visible()
    assert await page.evaluate("nativeCalls.filter(c=>c.action==='retry' && c.meetingId==='m1').length")==1
    assert not errors, errors
    await ctx.close()

async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch(); await run(b); await b.close()
    print('Passed: native recording routing, restore, meeting ownership and drain-before-end')

if __name__=='__main__': asyncio.run(main())
