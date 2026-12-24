import sys,re; sys.path.insert(0,'/home/claude/md/tools')
from pw import *; from playwright.sync_api import sync_playwright
B='http://localhost:5224'; fails=0
def check(n,ok,v=''):
    global fails; print(('PASS ' if ok else 'FAIL ')+n,(str(v)[:160] if v!='' else '')); fails+=0 if ok else 1
with sync_playwright() as p:
    b=browser(p)
    for w in (390,1440):
        c=ctx(b,w); c.grant_permissions(['clipboard-read','clipboard-write']); pg=c.new_page(); errs=[]
        pg.on('pageerror',lambda e:errs.append(str(e)[:200])); pg.on('console',lambda m:errs.append(m.text[:200]) if m.type=='error' else None)
        pg.goto(B+'/top?division=masters'); pg.wait_for_selector('#et-deck-list details.et-deck',timeout=90000); pg.wait_for_selector('#ref-lists .listcard',timeout=60000)
        check(f'{w} podium has three steps',pg.locator('#et-podium .podium-step').count()==3)
        check(f'{w} one number a row',pg.evaluate("[...document.querySelectorAll('#et-deck-list summary')].every(s=>s.querySelectorAll('.row-num').length==1)"))
        # row 2 -> Copy list: 2 taps on the page
        pg.click('#et-deck-list details.et-deck >> nth=1 >> summary'); pg.click('#et-deck-list details.et-deck[open] [data-rowcopy]'); pg.wait_for_timeout(2500)
        t=pg.evaluate('navigator.clipboard.readText()'); cards=[l for l in t.split('\n') if l and not re.match(r'^(Pokémon|Trainer|Energy): \d+$',l)]
        check(f'{w} row Copy list gives 60 for TCG Live',sum(int(l.split(' ')[0]) for l in cards)==60,t[:60])
        check(f'{w} one row open at a time',(pg.click('#et-deck-list details.et-deck >> nth=2 >> summary'),pg.locator('#et-deck-list details[open]').count())[1]==1)
        deck=pg.evaluate("document.querySelector('#et-deck-list details[open]').dataset.deck")
        pg.click('#et-deck-list details[open] [data-lists]'); pg.wait_for_function("d=>MetaScope.deckBest.deck===d&&new URLSearchParams(location.search).get('deck')===d",arg=deck,timeout=30000); pg.wait_for_timeout(800)
        check(f'{w} Best lists picks the deck and names it',deck.split(' ')[0] in pg.inner_text('#best-headline'),pg.inner_text('#best-headline'))
        n0=pg.locator('#ref-lists .listgroup > .card').count()
        pg.click('#best-choose'); pg.click('#best-size [data-size="3"]'); pg.wait_for_timeout(2500); pg.click('#best-choose-done'); pg.wait_for_timeout(600)
        check(f'{w} Choose lists: 3 lists',pg.locator('#ref-lists .listgroup > .card').count()<=3 and n0>=1,(n0,pg.locator('#ref-lists .listgroup > .card').count()))
        check(f'{w} one primary in the lists',pg.locator('#best-lists .btn-primary:visible').count()==1)
        pg.click('#ref-lists [data-copy]'); pg.wait_for_timeout(800); t=pg.evaluate('navigator.clipboard.readText()')
        check(f'{w} picked list copies 60',sum(int(l.split(' ')[0]) for l in t.split('\n') if l and not re.match(r'^(Pokémon|Trainer|Energy): \d+$',l))==60)
        if pg.locator('#ref-lists [data-pick]').count():
            pg.locator('#ref-lists [data-pick]').first.click(); pg.wait_for_timeout(600)
            check(f'{w} picking another list brings its foot',pg.locator('#ref-lists .is-selected [data-copy]').count()==1)
        pg.click('#ref-lists [data-rounds]'); pg.wait_for_timeout(700); check(f'{w} Rounds opens a sheet',pg.locator('#best-rounds-sheet:visible').count()==1); pg.keyboard.press('Escape'); pg.wait_for_timeout(500)
        pg.click('#ref-lists [data-cardview]'); pg.wait_for_timeout(900); check(f'{w} Cards opens a sheet',pg.locator('#best-card-sheet:visible').count()==1); pg.keyboard.press('Escape'); pg.wait_for_timeout(500)
        check(f'{w} Compare cards goes to its view',bool(re.search(r'/decks/.+\?view=compare',pg.get_attribute('#ref-lists [data-compare-view]','href') or '')))
        # the one sheet: division, size, event
        pg.click('#et-pick'); pg.click('#et-cut [data-cut="8"]'); pg.wait_for_function("MetaScope.eventTop.data&&MetaScope.eventTop.data.cut===8",timeout=30000); pg.click('#et-done'); pg.wait_for_timeout(500)
        check(f'{w} size 8 in the line and the way on',('Top 8' in pg.inner_text('#et-sub')) and '8 players' in pg.inner_text('#et-people'),pg.inner_text('#et-sub'))
        pg.click('#et-pick'); pg.click('#et-division [data-division="juniors"]'); pg.wait_for_function("MetaScope.eventTop.data.division==='juniors'",timeout=30000)
        ev=pg.evaluate("[...document.querySelectorAll('#et-event option')].map(o=>o.value)[2]"); pg.select_option('#et-event',ev); pg.wait_for_function("e=>String(MetaScope.eventTop.data.event.id)===e",arg=ev,timeout=30000); pg.click('#et-done'); pg.wait_for_timeout(500)
        check(f'{w} event and division in the address',('t='+ev in pg.url) and 'division=juniors' in pg.url,pg.url)
        pg.go_back(); pg.wait_for_timeout(2500); check(f'{w} Back returns to the event before',('t='+ev) not in pg.url,pg.url)
        check(f'{w} /top no sideways scroll, no errors',pg.evaluate('document.documentElement.scrollWidth-innerWidth')<=0 and not errs,errs[:3]); errs.clear()
        # lists view
        pg.goto(B+'/decks/Dragapult?division=masters'); pg.wait_for_selector('#best-other',timeout=60000); pg.wait_for_selector('#ref-lists .listcard',timeout=60000)
        check(f'{w} deck page: one set of controls',pg.locator('#best-lists .seg:visible, #best-lists select:visible').count()==0)
        pg.click('#best-other'); pg.wait_for_selector('#lv-list .lv-row',timeout=60000)
        check(f'{w} view has its address',('view=lists' in pg.url) and pg.locator('#best-lists:visible').count()==0,pg.url)
        check(f'{w} 50 rows then more',pg.locator('#lv-list .lv-row').count()==50 and pg.locator('[data-lv-more]').count()==1)
        pg.click('[data-lv-more]'); pg.wait_for_timeout(500); check(f'{w} more shows 100',pg.locator('#lv-list .lv-row').count()==100)
        pg.fill('#lv-search','stuttgart'); pg.wait_for_timeout(500); check(f'{w} search narrows',0<pg.locator('#lv-list .lv-row').count()<=50 and all('Stuttgart' in x for x in pg.locator('#lv-list .item-desc').all_inner_texts()[:10]))
        pg.fill('#lv-search',''); pg.click('#lv-filters'); pg.select_option('#lv-div','juniors'); pg.click('#lv-top [data-top="8"]'); pg.click('#lv-done'); pg.wait_for_timeout(600)
        check(f'{w} filters: juniors top 8',all(x.startswith('Juniors') for x in pg.locator('#lv-list .item-desc').all_inner_texts()) and 'Filters, 2 on' in pg.inner_text('#lv-filters'),pg.inner_text('#lv-count'))
        pg.locator('#lv-featured .lv-row').first.click(); pg.wait_for_timeout(1500); check(f'{w} a row opens the list viewer',pg.locator('#list-sheet:visible').count()==1)
        pg.keyboard.press('Escape'); pg.wait_for_timeout(600); check(f'{w} Escape returns to the view',pg.locator('#list-sheet:visible').count()==0 and 'view=lists' in pg.url)
        pg.click('.view-bar a'); pg.wait_for_selector('#best-lists:visible',timeout=60000); check(f'{w} the bar leads back to the deck','view=' not in pg.url,pg.url)
        check(f'{w} deck and view: no errors',not errs,errs[:3])
        c.close()
    b.close()
print('FAILURES',fails)
