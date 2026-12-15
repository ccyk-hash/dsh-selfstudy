/** 面板模板：`#panel-study` —— 由 `panels/index.js` 注入，index.html 只留骨架。 */
export default `      <section id="panel-study" hidden>
        <div class="split">
          <div class="pane">
            <header>
              <span id="treeHead">自学路线</span>
              <span class="spacer" style="flex: 1"></span>
              <button id="treeToggleAll" class="mini" title="展开或收起全部资料">全部展开</button>
              <button id="treeReload" title="重新读取资料与权重">刷新</button>
            </header>
            <div class="body">
              <div class="toolbar" style="margin: 0 0 8px">
                <label class="field" style="margin: 0; flex: 1">
                  <span>阶段</span>
                  <select id="treePhase">
                    <option value="midterm">期中</option>
                    <option value="final">期末</option>
                  </select>
                </label>
                <button class="primary" id="treeEnsure">生成课程</button>
              </div>
              <p class="note" id="treeLog" style="margin: 0 0 8px; white-space: pre-wrap"></p>
              <div class="treetot" id="treeTotals"></div>
              <div id="treeList"></div>
              <div class="empty" id="treeEmpty">先到「资料」导入教材或课件，再到「考纲」标权重</div>
            </div>
          </div>

          <div class="pane">
            <header>
              <span id="lesHead">讲义</span>
              <span class="spacer" style="flex: 1"></span>
              <span class="pill" id="lesPill" hidden></span>
            </header>
            <div class="body">
              <div class="empty" id="lesEmpty">左侧选一个单元开始自学；没有单元就先到「资料」导入课件</div>

              <div id="lesWrap" hidden>
                <div class="toolbar" style="margin: 0 0 10px">
                  <button id="lesOrigin">原文</button>
                  <button id="lesTeach" class="primary">AI 自学</button>
                  <button id="lesReTeach" title="忽略已有讲义，重新生成">重讲</button>
                  <button id="lesCards">出卡</button>
                  <button id="lesDone">标记学完</button>
                  <button id="lesNext" title="切换到下一节">下一节</button>
                </div>

                <div class="lesbody" id="lesBody" hidden></div>
                <div class="reader" id="lesOriginBox" hidden></div>

                <div class="lestools">
                  <div class="seg" id="lesToolTabs" role="tablist" aria-label="讲义工具">
                    <button type="button" role="tab" data-tool="ask" aria-pressed="false">AI 追问</button>
                    <button type="button" role="tab" data-tool="feyn" aria-pressed="false">费曼自测</button>
                    <button type="button" role="tab" data-tool="man" aria-pressed="false">手动出卡</button>
                    <button type="button" role="tab" data-tool="none" id="lesToolsHide" aria-pressed="true" hidden>收起</button>
                  </div>

                  <div class="toolbox" id="toolAsk" role="tabpanel" hidden>
                    <p class="note" style="margin: 0 0 8px">追问（<b>???</b> 表示接着讲）</p>
                    <textarea id="lesQ" rows="2" placeholder="??? 接着讲 / 这里为什么成立？"></textarea>
                    <div class="toolbar" style="margin: 8px 0 0">
                      <button class="primary" id="lesAsk">提问</button>
                      <span class="note" id="lesAskHint">讲义会追加「追讲」小节</span>
                    </div>
                  </div>

                  <div class="toolbox" id="toolFeyn" role="tabpanel" hidden>
                    <p class="note" style="margin: 0 0 8px">合上讲义，用自己的话讲一遍。AI 会按 0–5 档评分并指出漏洞。</p>
                    <textarea id="lesNote" rows="4" placeholder="我认为这一节的因果是……"></textarea>
                    <div class="toolbar" style="margin: 8px 0 0">
                      <label class="field" style="margin: 0">
                        <span>自评</span>
                        <select id="lesSelf">
                          <option value="0">0 完全讲不出</option>
                          <option value="1">1 只记得名词</option>
                          <option value="2">2 能复述结论</option>
                          <option value="3">3 能讲清因果</option>
                          <option value="4">4 能举例与反例</option>
                          <option value="5">5 能教别人并指出边界</option>
                        </select>
                      </label>
                      <button class="primary" id="lesFeyn">提交评分</button>
                    </div>
                    <div class="lesfeyn" id="lesFeynOut" hidden></div>
                  </div>

                  <div class="toolbox" id="toolMan" role="tabpanel" hidden>
                    <p class="note" style="margin: 0 0 8px">离线也能用，卡进审核队列。</p>
                    <label class="field wide"><span>正面</span><input id="manFront" type="text" placeholder="问什么" /></label>
                    <label class="field wide" style="margin-top: 8px"><span>背面</span><textarea id="manBack" rows="3" placeholder="答什么"></textarea></label>
                    <div class="toolbar" style="margin: 8px 0 0">
                      <button class="primary" id="manAdd">加入审核</button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- 错题本（M3.2）：分科记录 → AI 解析 → 一键转卡 -->
`
