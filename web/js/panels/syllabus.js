/** 面板模板：`#panel-syllabus` —— 由 `panels/index.js` 注入，index.html 只留骨架。 */
export default `      <section id="panel-syllabus" hidden>
        <div class="pane">
          <header>
            考纲权重
            <span class="spacer" style="flex: 1"></span>
            <span class="pill" id="aiPill">检查中…</span>
          </header>
          <div class="body">
            <p class="note" id="aiHint" style="margin-top: 0"></p>
            <div class="wlv">
              <span><b>0</b> 跳过</span><span><b>1</b> 速览</span><span><b>2</b> 常规</span><span><b>3</b> 深挖</span>
            </div>
            <div class="toolbar" style="margin-bottom: 10px">
              <label class="field" style="margin: 0">
                <span>阶段</span>
                <select id="syPhase">
                  <option value="midterm">期中</option>
                  <option value="final">期末</option>
                </select>
              </label>
              <button id="syExtract">从资料提取（AI）</button>
              <button id="syDraft">按大纲起草</button>
              <button id="syClear">清空本阶段</button>
            </div>
            <p class="note" id="syLog" style="margin: 0; white-space: pre-wrap"></p>
          </div>
        </div>

        <div class="pane" style="margin-top: 14px">
          <header>
            知识点
            <span class="spacer" style="flex: 1"></span>
            <span class="note" id="syCount"></span>
          </header>
          <div class="body">
            <div id="syList"></div>
            <div class="empty" id="syEmpty">还没有权重：先「从课件提取」，或「按大纲起草」后手动打星</div>
            <div class="toolbar" style="margin: 12px 0 0">
              <input id="syNewTopic" type="text" placeholder="新增知识点名称" style="flex: 1; min-width: 200px" />
              <button class="primary" id="syAdd">加入并标为 2 档</button>
            </div>
          </div>
        </div>
      </section>

      <!-- 自学（M2.3）：树 → 讲义 → 出卡 → 费曼 -->
`
