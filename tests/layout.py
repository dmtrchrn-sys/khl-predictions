"""Offline layout check. Optional screenshot destination via KHL_SHOTS."""
import os
import re
from pathlib import Path
from playwright.sync_api import sync_playwright

root = Path(__file__).resolve().parents[1]
shots = os.getenv("KHL_SHOTS")
if shots:
    Path(shots).mkdir(parents=True, exist_ok=True)

def read(name):
    return (root / name).read_text(encoding="utf8")

source, count = re.subn(r"^init\(\)\.catch\([\s\S]*?^\);", "", read("app.js"), flags=re.M)
assert count == 1, "Check offline bootstrap"
html = re.sub(r"<script\b[^>]*></script>|<link\b[^>]*>", "", read("index.html"))
errors = []

def local_only(route):
    url = route.request.url
    if url == "https://offline.invalid/inside-dot.json":
        return route.fulfill(path=root / "inside-dot.json")
    if url == "https://offline.invalid/frost21.svg?v=3" or re.fullmatch(r"https://offline\.invalid/(icon-180|clubs/[0-9]+)\.png", url):
        route.fulfill(path=root / url.split("/", 3)[3].split("?")[0])
    else:
        errors.append("Unexpected request to " + url.split("/")[2])
        route.abort()

with sync_playwright() as p:
    browser = (p.webkit.launch() if os.getenv("KHL_WEBKIT") else
               p.chromium.launch(executable_path=os.getenv("CHROMIUM_PATH")))
    page = browser.new_page(reduced_motion="reduce", service_workers="block",
                            is_mobile=True, has_touch=True)
    page.route("**/*", local_only)
    page.on("pageerror", lambda error: errors.append(str(error)))
    page.set_content(html.replace("<head>", '<head><base href="https://offline.invalid/">'))
    page.add_style_tag(content=read("style.css"))
    page.add_script_tag(content=read("config.js"))
    page.add_script_tag(content=source)
    page.evaluate("""() => {
      state.user = {id:1};
      state.profile = {username:'Игрок'};
      state.teams = new Map([[1,'Длинное название хоккейного клуба'],[7,'Команда Бета']].map(([id,name]) =>
        [id,{id,khl_id:id,name,conference:'west'}]));
      state.stats = new Map([1,7].map((id,i) =>
        [id,{team_id:id,rank:i+1,wins:1,losses:1,played:2,points:2,last5:[]}]));
      const start_at = new Date(Date.now()+60000).toISOString();
      const game = {start_at,home_team_id:1,away_team_id:7};
      state.matches = [{...game,id:1,status:'finished',home_score:3,away_score:0,finish_type:'reg'},
        {...game,id:2,status:'scheduled',prediction_phase:'open'}];
      state.predictions.set(1,{match_id:1,home_score:4,away_score:1,finish_type:'reg',points:5});
      state.historyRows = state.matches;
      state.predictionDate = dateKey(start_at);
      $('season').textContent = CONFIG.SEASON;
      $('schedule-date').value = state.predictionDate;
      rankedPlayers = async () => ['Игрок','Жена'].map((username,i) =>
        ({user_id:i+1,username,played_predictions:1,total_points:5-i,exact_predictions:0}));
      state.db = {rpc:()=>({order:()=>({range:async()=>({data:[],error:null})})})};
    }""")
    assert not page.locator("header img").count()
    for width in [320, 375, 390, 430, 1366]:
        page.set_viewport_size({"width": width, "height": 820})
        assert page.locator("header h1").evaluate("el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().width <= innerWidth")
        for tab in ["inside", "season-page", "leaderboard", "profile", "predictions"]:
            page.locator(f'button[data-tab="{tab}"]').click(timeout=3000)
            page.locator(f"#{tab}").wait_for(state="visible", timeout=3000)
            page.evaluate("window.scrollTo(0,0)")
            page.wait_for_timeout(220)
            bad = page.evaluate("""() => [...document.querySelectorAll(
              'html,button,summary,select,.score-controls')].filter(el => el.clientWidth &&
              (el.scrollWidth > el.clientWidth + 1 ||
              (el !== document.documentElement && el.scrollHeight > el.clientHeight + 1)))
              .map(el=>el.id || el.className || el.tagName)""")
            if tab == "season-page":
                assert page.locator("#standings").evaluate("el => el.open")
                assert not page.locator("#schedule").evaluate("el => el.open")
                assert not page.locator("#player-stats").evaluate("el=>el.open")
                page.evaluate("""() => {
                  const team=id=>({id,khl_id:id,players:[
                    {khl_id:id,name:id===1?"Александр Бета":"Алексей Оченьдлиннаяфамилия",role_key:"forward",shirt_number:5,stats:{toi:18,pim:0,shots:5}},
                    {khl_id:100+id,name:"Вратарь "+id,role_key:"goaltender",shirt_number:1,stats:{toi:60,pim:0}}
                  ]});
                  const home=team(1),away=team(7);
                  reportCache.set(1,{game_state_key:"finished",home,away,goals:[{author:{...home.players[0],team_id:1}}]});
                }""")
                page.locator("#player-stats > summary").click()
                page.locator("#sk-list summary").first.wait_for(timeout=3000)
                assert page.locator("#sk-list strong").all_text_contents()==["1","0"]
                page.locator("#sk-list summary").first.click()
                if shots and width==375:
                    page.locator("#player-stats").screenshot(path=str(Path(shots)/"sk.png"))
                assert page.evaluate("document.documentElement.scrollWidth<=innerWidth+1")
                page.select_option("#sk-club","7")
                assert page.locator("#sk-list strong").all_text_contents()==["0"]
                page.select_option("#sk-role","goaltender")
                assert page.locator("#sk-list strong").all_text_contents()==["1"]
                page.fill("#sk-search","xyz")
                assert not page.locator("#sk-list summary").count()
                page.fill("#sk-search","")
                page.select_option("#sk-club","")
                page.select_option("#sk-role","")
                page.select_option("#sk-sort","pts")
                page.locator("#player-stats > summary").click()
                page.evaluate("reportCache.clear()")
                for section in ["schedule"]:
                    page.locator(f"#{section} > summary").click()
                    assert page.locator(f"#{section}").evaluate("el => el.open")
                assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
                # Explicitly close standings and leave schedule open.
                page.locator("#standings > summary").click()
                assert not page.locator("#standings").evaluate("el => el.open")
                page.evaluate("renderCurrentTab()")
                assert not page.locator("#standings").evaluate("el => el.open")
                assert page.locator("#schedule").evaluate("el => el.open")
                page.locator('button[data-tab="inside"]').click()
                page.locator('button[data-tab="season-page"]').click()
                assert page.locator("#standings").evaluate("el => el.open")
                assert not page.locator("#schedule").evaluate("el => el.open")
            assert not bad, (width, tab, bad)
            if shots:
                page.screenshot(path=str(Path(shots) / f"{width}-{tab}.png"), full_page=True)
        assert page.locator(".result-card").count() and page.locator(".pick").count()
        print(width, "OK")
    page.evaluate("""async () => {
      state.db.rpc = name => ({order:()=>({range:async()=>({data:[{
        match_id:1,home_score:3,away_score:2,finish_type:name==='dot_picks'?'reg':'ot',points:name==='dot_picks'?5:4
      }],error:null})})});
      await updateOpponents();
    }""")
    page.locator('.rival-fold summary').click(timeout=3000)
    assert page.locator('[data-opponent] .result-line').count() == 2
    assert page.locator('[data-opponent] .rival-entry:last-child').is_visible()
    assert page.locator('.result-card .result-points strong').all_text_contents() == ["5","4","5"]
    assert "способ завершения" in page.locator('.rival-ai .result-points').inner_text()
    assert "способ завершения" not in page.locator('.rival-human .result-points').inner_text()
    assert page.locator(".rival-fold summary").inner_text() == "Прогнозы соперников"
    if shots:
        page.locator('.result-card').screenshot(path=str(Path(shots) / 'dot.png'))
    # Exercise cross-day navigation with real controls and synthetic RPC results.
    page.set_viewport_size({"width":375,"height":812})
    page.evaluate("""() => {
      const day = state.predictionDate;
      const tomorrow = dayOffset(day,1);
      state.matches[1].start_at = tomorrow+'T12:00:00Z';
      const evening = new Date(day+'T17:00:00Z');
      const select = nextMissing;
      if (select(new Date(+evening-1)) || select(evening)?.id !== 2) throw Error("Reminder time");
      state.matches.push({...state.matches[1],id:3,start_at:dayOffset(day,2)+'T12:00:00Z'});
      state.predictions.set(2,{match_id:2});
      if (select(evening)) throw Error("Reminder after completion");
      state.predictions.delete(2);
      nextMissing = () => select(evening);
      const game = state.matches[0];
      for (let i=1;i<=4;i++) {
        state.matches.unshift({...game,id:10+i,start_at:dayOffset(day,-i)+'T12:00:00Z'});
        state.predictions.set(10+i,{match_id:10+i,home_score:3,away_score:0,points:10,finish_type:'reg'});
      }
      state.db.rpc = () => ({order:()=>({range:async()=>({data:[{match_id:1,points:0},{match_id:12,points:8}],error:null})})});
      state.predictionDate = dayOffset(day,-1);
      renderPredictions();
    }""")
    page.locator("#next-missing").click(timeout=3000)
    assert page.evaluate("document.activeElement.id") == "match-2"
    page.locator('button[data-tab="leaderboard"]').click()
    page.locator('.duel-numbers').wait_for(timeout=3000)
    assert page.locator('.duel-numbers b').inner_text() == "5 : 0"
    page.locator('.duel-day button').first.click()
    assert page.locator('.duel-numbers b').inner_text() == "10 : —"
    assert page.locator('.duel-history polyline').get_attribute('points').count(' ') == 4
    if shots:
        page.locator('.duel-history').screenshot(path=str(Path(shots) / "days.png"))
    for mode in ["week","month","day"]:
        page.locator(f'[data-period="{mode}"]').click()
        assert page.locator(f'[data-period="{mode}"]').get_attribute("aria-pressed") == "true"
        if shots:
            page.locator('.duel-history').screenshot(path=str(Path(shots) / f"{mode}.png"))
    page.locator('button[data-tab="profile"]').click()
    page.locator("#profile .profile-analysis-rates").last.wait_for(timeout=3000)
    assert page.locator("#profile .badges").count() == 0
    page.locator('button[data-tab="leaderboard"]').click()
    page.locator('.duel-player .avatar-female').click(timeout=3000)
    page.locator('#leaderboard-table .profile-identity .avatar-female').wait_for(timeout=3000)
    page.locator('[data-back-board]').click()
    page.locator('.duel-history .duel-numbers').wait_for(timeout=3000)
    # Exercise fast navigation with a pending response and a full season.
    page.set_viewport_size({"width":390,"height":844})
    result = page.evaluate("""async () => {
      const seed = state.matches[0];
      for (let i=1;i<=800;i++) {
        const id=1000+i;
        state.matches.unshift({...seed,id,start_at:new Date(Date.now()-i*18000000).toISOString()});
        state.predictions.set(id,{match_id:id,home_score:3,away_score:0,points:10,finish_type:'reg'});
      }
      let calls=0;
      state.db.rpc=()=>({order:()=>({range:async()=>{
        calls++;
        await new Promise(resolve=>setTimeout(resolve,100));
        return {data:[],error:null};
      }})});
      showTab('leaderboard');
      await new Promise(resolve=>setTimeout(resolve,0));
      for(let i=0;i<10;i++) {
        for(const tab of ['season-page','inside','predictions','profile','leaderboard']) showTab(tab);
      }
      showTab('predictions');
      await new Promise(resolve=>setTimeout(resolve,200));
      return [state.tab,document.querySelectorAll('.page:not([hidden])').length,
              pendingReads.size, calls, document.documentElement.scrollWidth<=innerWidth+1];
    }""")
    assert result == ['predictions',1,0,1,True], result
    print("Rapid navigation OK",result)
    # One post per date, clear facts, and stable details across data refresh.
    page.set_viewport_size({"width":320,"height":820})
    dates = page.evaluate("""() => {
      const today = dateKey();
      const at = (day,time="12:00") => day+"T"+time+":00+03:00";
      const game = (id,day,status,extra={}) => ({id,home_team_id:1,away_team_id:7,start_at:at(day),status,...extra});
      const yesterday=dayOffset(today,-1),tomorrow=dayOffset(today,1);
      state.matches = [
        game(1,today,"finished",{home_score:3,away_score:2,finish_type:"ot"}),
        game(2,today,"finished",{home_score:0,away_score:4,finish_type:"reg"}),
        {...game(3,today,"live"),start_at:new Date().toISOString(),live:{period:2,home_score:1,away_score:1,observed_at:new Date().toISOString()}},
        game(4,tomorrow,"scheduled"),
        game(5,dayOffset(today,2),"scheduled")
      ];
      state.historyRows = state.matches.concat(Array.from({length:10},(_,i)=>
        game(10+i,dayOffset(today,-i-1),"finished",{home_score:2,away_score:1,finish_type:"reg"})));
      state.scheduleLoaded = true;
      window.reportCalls = [];
      state.db.functions = {invoke: async (fn,{body}) => {
        if(fn==="khl-news")return {data:{rows:[
          {path:"/news/"+today.replaceAll("-","/")+"/1.html",title:"Новость <КХЛ>",brief:"Короткая сводка"},
          {path:"/news/"+today.replaceAll("-","/")+"/0.html",title:"Новость КХЛ"},
          {path:"javascript:alert(1)",title:"Invalid"}
        ]}};
        if(fn!=="khl-details")throw Error("Unexpected function");
        reportCalls.push(body.games.map(g=>g.match));
        await new Promise(resolve=>setTimeout(resolve,40));
        const rows = body.games.map(({match})=>{
          if(match===2)return null; // unavailable protocol
          const row=state.matches.find(m=>m.id===match)||state.historyRows.find(m=>m.id===match);
          const home={khl_id:1,id:101,shots:33,ppg:2,ppc:4},away={khl_id:7,id:107,shots:25,ppg:0,ppc:3};
          return {khl_id:match,game_state_key:row.status==="finished"?"finished":"in_progress",
            home,away,updated:new Date().toISOString(),
            scores:{first_period:"0:1",second_period:"1:1",third_period:"1:0",overtime:"1:0"},
            goals:[{author:{name:"Игрок Альфа",team_id:101},assistants:[{name:"Игрок Гамма",team_id:101}],period:2,time:1200},
              {author:{name:"Игрок Бета",team_id:107},period:1,time:400},
              {author:{name:"Игрок Альфа",team_id:101},period:3,time:2400},
              {author:{name:"Буллитист",team_id:101},period:5,status_abbr:"шб",time:3900}]};
        }).filter(Boolean);
        return {data:{rows},error:null};
      }};
      showTab("inside");
      return {today,yesterday,tomorrow};
    }""")
    current = page.locator(f'[data-inside-day="{dates["today"]}"]')
    assert current.evaluate("el=>el.open")
    assert current.get_by_text("Цифры дня",exact=True).is_visible()
    assert current.get_by_text("Главные события",exact=True).is_visible()
    assert current.locator(".inside-match").count() == 3
    assert current.locator(".inside-match.live").count() == 1
    assert current.locator(".inside-metrics b").all_text_contents() == ["2","9","1"]
    assert current.get_by_text("Матчи дня",exact=True).is_visible()
    assert page.locator("[data-inside-day]").evaluate_all("els=>new Set(els.map(el=>el.dataset.insideDay)).size===els.length")
    # Nested games are closed by default and do not fetch protocols.
    assert page.evaluate("reportCalls.length") == 0
    assert current.locator("[data-inside-match][open]").count() == 0
    first=current.locator('[data-inside-match="1"]')
    first.locator(":scope > summary").click()
    assert first.get_by_text("Итог матча",exact=True).is_visible()
    first.get_by_text("Как прошла игра",exact=True).wait_for(timeout=4000)
    assert "уступали 1:2" in first.inner_text()
    assert "Игрок Альфа" in first.inner_text()
    assert "Буллитист" not in first.inner_text()
    assert not first.get_by_text("Форма команд",exact=True).count()
    assert page.evaluate("reportCalls[0]") == [1]
    failed=current.locator('[data-inside-match="2"]')
    failed.locator(":scope > summary").click()
    page.wait_for_function("reportCalls.some(ids=>ids.includes(2)) && !insideReportBusy",timeout=4000)
    failed.get_by_text("Протокол пока недоступен.",exact=False).wait_for(timeout=4000)
    assert first.evaluate("el=>el.open")
    future = page.locator(f'[data-inside-day="{dates["tomorrow"]}"]')
    assert not future.evaluate("el=>el.open")
    future.locator(":scope > summary").click()
    news=future.locator(".daily-news")
    assert not news.evaluate("el=>el.open")
    news.locator("summary").click()
    news.get_by_text("Новость <КХЛ>",exact=False).wait_for(timeout=3000)
    assert news.locator(".news-list a").count()==1
    assert news.locator(".news-list em").inner_text()=="Короткая сводка"
    if shots:
        news.screenshot(path=str(Path(shots) / "news.png"))
    game=future.locator('[data-inside-match="4"]')
    assert not game.evaluate("el=>el.open")
    game.locator(":scope > summary").click()
    assert game.get_by_text("Форма команд",exact=True).is_visible()
    assert game.locator(".inside-form-card").count() == 2
    game.locator(".inside-factors summary").click()
    assert "Дни отдыха" in game.inner_text()
    assert page.locator(".week-recap").count()==1
    game.get_by_text("Игрок Альфа",exact=True).wait_for(timeout=4000)
    assert "Ключевые игроки" in game.inner_text()
    assert "Большинство" in game.inner_text()
    assert "Очные встречи" in game.inner_text()
    assert "Итог матча" not in game.inner_text()
    assert page.evaluate("reportCalls.flat().every(id=>id!==4&&id!==5)")
    assert page.evaluate("reportCalls.every(ids=>ids.length<=5)")
    if shots:
        game.screenshot(path=str(Path(shots) / "inside-preview.png"))
        first.screenshot(path=str(Path(shots) / "inside-result.png"))
    page.evaluate("""() => {
      const base={day:dateKey(state.matches.find(m=>m.id===4).start_at),match_id:4,url:"https://www.khl.ru/news/"};
      editorial=[
        {...base,phase:"preview",text:"<b>Анонс</b>"},
        {...base,phase:"final",score:"4:2",text:"Ошибка"},
        {...base,phase:"final",score:"3:2",text:"Обзор"}
      ];
      paintEditorial();
    }""")
    assert "<b>Анонс</b>" in game.locator("[data-editorial]").inner_text()
    # Both levels preserve expansion on data changes and the preview is replaced.
    page.evaluate("""() => {
      const match=state.matches.find(m=>m.id===4);
      Object.assign(match,{status:"finished",home_score:3,away_score:2,finish_type:"reg"});
      renderInside();
    }""")
    assert game.locator("[data-editorial] p").inner_text()=="Обзор"
    assert news.evaluate("el=>el.open")
    assert game.evaluate("el=>el.open") and first.evaluate("el=>el.open")
    assert game.get_by_text("Итог матча",exact=True).is_visible()
    assert not game.get_by_text("Форма команд",exact=True).count()
    game.get_by_text("Как прошла игра",exact=True).wait_for(timeout=4000)
    current.locator(":scope > summary").click()
    page.evaluate("renderInside()")
    assert not current.evaluate("el=>el.open") and future.evaluate("el=>el.open")
    page.locator('[data-inside-more="past"]').click()
    assert page.locator('[data-inside-day]').count() == 12
    assert not current.evaluate("el=>el.open") and future.evaluate("el=>el.open")
    current.locator(":scope > summary").click()
    assert first.evaluate("el=>el.open")
    assert page.evaluate("document.documentElement.scrollWidth <= innerWidth + 1")
    for width in [320,375,390,430,1366]:
        page.set_viewport_size({"width":width,"height":820})
        assert page.evaluate("""() => [...document.querySelectorAll('.inside-game summary,.inside-article,.inside-form-card,.inside-player')].every(el=>!el.clientWidth||el.scrollWidth<=el.clientWidth+1)""")
    if shots:
        page.set_viewport_size({"width":390,"height":844})
        page.screenshot(path=str(Path(shots) / "inside-digest.png"),full_page=True)
    assert game.get_by_text("Герой дня",exact=True).count()==0
    future.get_by_text("Герой дня",exact=True).wait_for(timeout=3000)
    assert "Игрок Альфа" in future.locator("[data-day-leaders]").inner_text()
    page.evaluate("""() => {
      const upcoming=state.matches.find(m=>m.id===5);
      state.matches.push({...upcoming,id:6});
      renderInside();
    }""")
    page.locator('[data-inside-more="future"]').click()
    assert page.locator(".inside-pick").count()==1
    page.locator('[data-inside-match="5"]').evaluate("el=>el.closest('[data-inside-day]').open=true")
    if shots:
        page.locator('.inside-game.featured').screenshot(path=str(Path(shots) / 'focus.png'))
    print("Daily digest OK")
    browser.close()
assert not errors, errors
