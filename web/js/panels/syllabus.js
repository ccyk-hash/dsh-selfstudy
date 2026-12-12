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
              <button id="syExtract">读资料 · 比对新权重</button>
              <button id="syDraft">按证据起草</button>
              <button id="syConfigToggle" aria-expanded="false" aria-controls="syConfig">提取设置 ▾</button>
              <button id="syClear">清空本阶段</button>
            </div>

            <div id="syConfig" class="sycfg" hidden>
              <p class="note" style="margin: 0 0 8px">
                勾选参与提取的资料。「显式考纲」最可信，「课件」其次；教材默认不勾（整本太长，交给导师分批读）。
              </p>
              <div id="sySources" class="srclist">
                <p class="note" style="margin: 0">正在读资料清单…</p>
              </div>
              <label class="field wide" style="margin: 10px 0 0">
                <span>补充提示（可选）</span>
                <textarea id="syHint" rows="2" placeholder="老师口头划的重点 / 排除章节，例如「第三章不考，重点在机理题」"></textarea>
              </label>
            </div>

            <div id="syCover" class="cover" hidden>
              <div class="coverhead">
                <span id="syCoverText">—</span>
                <span class="spacer" style="flex: 1"></span>
                <button id="syMissFill" hidden>全部补 2 档</button>
                <button id="syMissToggle" hidden>未覆盖单元</button>
              </div>
              <div class="coverbar"><i id="syCoverFill"></i></div>
              <ul id="syMissList" class="misslist" hidden></ul>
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
            <input id="syFilter" type="text" placeholder="筛选知识点（空格分隔多个关键词）"
                   style="margin-bottom: 8px" />
            <div id="syList"></div>
            <div class="empty" id="syEmpty">还没有权重：先「读资料 · 比对新权重」，或「按证据起草」后逐条打星</div>
            <div class="toolbar" id="syMore" hidden style="margin: 8px 0 0; justify-content: center">
              <button class="mini">显示更多</button>
            </div>
            <div class="toolbar" style="margin: 12px 0 0">
              <input id="syNewTopic" type="text" placeholder="新增知识点名称" style="flex: 1; min-width: 200px" />
              <button class="primary" id="syAdd">加入并标为 2 档</button>
            </div>
          </div>
        </div>
      </section>

      <!-- 权重比对弹窗：盖在页面上，不替换页面 -->
      <div class="modal" id="syDiffModal" hidden>
        <div class="sheet sy-sheet">
          <h3 id="syDiffTitle">权重比对</h3>
          <p class="note" id="syDiffSum" style="margin: 0 0 10px"></p>
          <label class="modalchk"><input type="checkbox" id="syDiffAllow" /> 允许覆盖「手动」锁定的知识点</label>
          <div class="dlist" id="syDiffList"></div>
          <div class="foot">
            <button id="syDiffCancel">取消</button>
            <button class="primary" id="syDiffApply">确认应用</button>
          </div>
        </div>
      </div>

      <!-- 自学（M2.3）：树 → 讲义 → 出卡 → 费曼 -->
`
