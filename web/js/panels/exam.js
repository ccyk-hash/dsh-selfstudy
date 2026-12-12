/** 面板模板：`#panel-exam` —— 由 `panels/index.js` 注入，index.html 只留骨架。 */
export default `      <section id="panel-exam" hidden>
        <div class="split">
          <div>
            <div class="pane">
              <header>
                出卷参数
                <span class="spacer" style="flex: 1"></span>
                <span class="note" id="exHint"></span>
              </header>
              <div class="body">
                <div class="formgrid">
                  <label class="field">
                    <span>阶段</span>
                    <select id="exPhase">
                      <option value="midterm">期中</option>
                      <option value="final">期末</option>
                      <option value="normal">平时</option>
                    </select>
                  </label>
                  <label class="field">
                    <span>题量</span>
                    <input id="exTotal" type="number" min="1" max="200" value="20" />
                  </label>
                  <label class="field">
                    <span>关联样卷</span>
                    <select id="exSample"><option value="">不关联（按蓝图微调）</option></select>
                  </label>
                  <label class="field">
                    <span>卷子标题</span>
                    <input id="exTitle" placeholder="留空自动命名" />
                  </label>
                </div>
                <div class="toolbar" style="margin: 10px 0 0">
                  <button id="exBlueprint">预览蓝图</button>
                  <button class="primary" id="exCreate">出卷并打印</button>
                  <span class="spacer" style="flex: 1"></span>
                  <span class="note">蓝图 = 考纲权重 ×（1 + 错题系数）</span>
                </div>
              </div>
            </div>

            <div class="pane" style="margin-top: 14px">
              <header>
                蓝图
                <span class="spacer" style="flex: 1"></span>
                <span class="note" id="exBpNote"></span>
              </header>
              <div class="body">
                <div id="exBpList"></div>
                <div class="empty" id="exBpEmpty">点「预览蓝图」看这份卷子怎么配题</div>
              </div>
            </div>
          </div>

          <div class="pane">
            <header>
              已出的卷子
              <span class="spacer" style="flex: 1"></span>
              <button id="exRefresh">刷新</button>
            </header>
            <div class="body">
              <div id="exList"></div>
              <div class="empty" id="exEmpty">这个学科还没有出过卷子：左边设定题量后点「生成试卷」</div>
            </div>
          </div>
        </div>
      </section>

      <!-- 统计（M4.1：跨科总览 / 单科独立诊断，纯 SVG 图表） -->
`
