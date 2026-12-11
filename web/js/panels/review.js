/** 面板模板：`#panel-review` —— 由 `panels/index.js` 注入，index.html 只留骨架。 */
export default `      <section id="panel-review" hidden>
        <div class="toolbar">
          <button class="primary" id="startReview">进入全屏复习流</button>
          <span class="note" id="reviewHint"></span>
        </div>
        <div class="tablewrap">
          <table>
            <thead>
              <tr><th style="width: 40%">正面</th><th>背面</th><th style="width: 120px">到期</th></tr>
            </thead>
            <tbody id="reviewPreview"></tbody>
          </table>
        </div>
      </section>

      <!-- 题库 -->
`
