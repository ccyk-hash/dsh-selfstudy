/** 面板模板：`#panel-mistakes` —— 由 `panels/index.js` 注入，index.html 只留骨架。 */
export default `      <section id="panel-mistakes" hidden>
        <div class="split">
          <div>
            <div class="pane">
              <header>
                记一道错题
                <span class="spacer" style="flex: 1"></span>
                <span class="note" id="mkHint"></span>
              </header>
              <div class="body">
                <label class="field">
                  <span>题干</span>
                  <textarea id="mkStem" rows="4" placeholder="题目原文，或你自己的复述…"></textarea>
                </label>
                <div class="formgrid" style="margin-top: 10px">
                  <label class="field">
                    <span>我的答案</span>
                    <input id="mkWrong" placeholder="当时写的 / 选的" />
                  </label>
                  <label class="field">
                    <span>正确答案</span>
                    <input id="mkCorrect" placeholder="订正后的" />
                  </label>
                  <label class="field">
                    <span>错因</span>
                    <select id="mkErrType"></select>
                  </label>
                  <label class="field">
                    <span>章节</span>
                    <input id="mkChap" placeholder="如 第9章_糖类和糖生物学" />
                  </label>
                </div>
                <div class="toolbar" style="margin: 10px 0 0">
                  <button class="primary" id="mkAdd">记下来</button>
                  <button id="mkReset">清空</button>
                  <span class="spacer" style="flex: 1"></span>
                  <span class="note" id="mkEditNote" hidden>正在改一条已有错题</span>
                  <button id="mkCancelEdit" hidden>取消编辑</button>
                </div>
              </div>
            </div>

            <div class="pane" style="margin-top: 14px">
              <header>
                错因分布
                <span class="spacer" style="flex: 1"></span>
                <span class="note" id="mkTotal"></span>
              </header>
              <div class="body">
                <div id="mkErrBars"></div>
                <div class="empty" id="mkNoStat">还没有错题：复习时打「重来/困难」会自动收进来</div>
              </div>
            </div>
          </div>

          <div class="pane">
            <header>
              错题列表
              <span class="spacer" style="flex: 1"></span>
              <span class="note" id="mkAlertNote"></span>
            </header>
            <div class="body">
              <div class="toolbar" style="margin-bottom: 10px">
                <div class="search-wrap">
                  <input type="search" id="mkSearch" placeholder="搜题干/答案…" />
                  <button type="button" class="search-clear" id="mkClear" aria-label="清空搜索词" hidden>×</button>
                </div>
                <select id="mkFilterChap"><option value="">全部章节</option></select>
                <select id="mkFilterErr"><option value="">全部错因</option></select>
                <button id="mkSearchBtn">筛选</button>
              </div>
              <div id="mkList"></div>
              <div class="empty" id="mkEmpty">还没有错题：左边记一道，或先在复习里发现漏洞</div>
              <div class="pager">
                <button id="mkPrev">上一页</button>
                <span class="note" id="mkPageInfo"></span>
                <button id="mkNext">下一页</button>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 出卷（M3.3） -->
`
