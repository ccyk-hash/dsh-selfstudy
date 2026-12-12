/** 面板模板：`#panel-docs` —— 由 `panels/index.js` 注入，index.html 只留骨架。 */
export default `      <section id="panel-docs" hidden>
        <div class="split">
          <div>
            <div class="pane">
              <header>导入</header>
              <div class="body">
                <div class="formgrid">
                  <label class="field">
                    <span>资料类型</span>
                    <select id="impRole">
                      <option value="textbook">教材</option>
                      <option value="slides">课件</option>
                      <option value="notes">笔记</option>
                      <option value="exam_sample">样卷</option>
                    </select>
                  </label>
                  <label class="field">
                    <span>页码偏移</span>
                    <input id="impOffset" type="number" value="0" step="1" />
                  </label>
                  <label class="field wide">
                    <span>标题（留空取文件名）</span>
                    <input id="impTitle" type="text" placeholder="例如 微积分专题_扫描版" />
                  </label>
                  <label class="field wide">
                    <span>源文件路径（D 盘）</span>
                    <input id="impPath" type="text" placeholder="D:\\...\\book.pdf" />
                  </label>
                </div>
                <div class="drop" id="impDrop" style="margin-top: 10px">
                  把 PDF / MD / HTML / DOCX 拖到这里，或在上方填路径
                </div>
                <div class="toolbar" style="margin-top: 10px; margin-bottom: 0">
                  <button class="primary" id="impGo">检查并导入</button>
                  <span class="note" id="impHint">先预检，冲突会在弹窗里确认</span>
                </div>
                <p class="note" id="impLog" style="margin-bottom: 0; white-space: pre-wrap"></p>
              </div>
            </div>

            <div class="pane" style="margin-top: 14px">
              <header>
                金库
                <span class="spacer" style="flex: 1"></span>
                <button id="resAutoChapter" title="按标题与教材章名做本地匹配，给课件补章归属">自动匹配章</button>
                <label class="note" style="display: flex; gap: 5px; align-items: center; margin-left: 8px">
                  <input type="checkbox" id="resArchived" /> 含归档
                </label>
              </header>
              <ul class="reslist" id="resList"></ul>
            </div>
          </div>

          <div class="pane">
            <header>
              <span id="unitHead">单元</span>
              <span class="spacer" style="flex: 1"></span>
              <label class="note" style="display: flex; gap: 5px; align-items: center">
                章归属
                <select id="resChapterHint" title="这份资料属于哪一章（考纲据此归并课件单元）">
                  <option value="">未指定</option>
                </select>
              </label>
              <button id="unitRepair" title="按内容哈希扫描并修复断链指针">修复断链</button>
            </header>
            <div class="body">
              <ul class="unitlist" id="unitList"></ul>
              <div class="reader" id="unitReader" hidden></div>
              <div class="empty" id="unitEmpty">左侧选一份资料；没有资料就先到「资料」页导入教材或课件</div>
            </div>
          </div>
        </div>
      </section>

      <!-- 考纲（M2.2）：AI 提取 + 手动四档打星 -->
`
