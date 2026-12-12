/** 面板模板：`#panel-today` —— 由 `panels/index.js` 注入，index.html 只留骨架。 */
export default `      <section id="panel-today">
        <div class="grid" id="statGrid"></div>
        <div class="actions">
          <button class="primary" id="goAudit">开始审核</button>
          <button class="primary" id="goReview">开始复习</button>
        </div>
        <p class="banner" id="phaseBanner" hidden></p>
        <h2>说明</h2>
        <p class="note" id="todayNote"></p>

        <details class="pane-collapsible" id="todayMaint">
          <summary>维护与数据逃生舱</summary>
          <h2>维护</h2>
          <div class="toolbar">
            <button id="backupNow">立即备份</button>
            <button id="refreshBackups">刷新备份列表</button>
            <span class="note" id="backupInfo">—</span>
          </div>
          <div class="tablewrap" id="backupWrap" hidden>
            <table>
              <thead><tr><th style="width: 140px">日期</th><th>文件</th><th style="width: 110px">大小</th></tr></thead>
              <tbody id="backupRows"></tbody>
            </table>
          </div>

          <h2>数据逃生舱</h2>
          <p class="note">
            把题库整体导出成通用格式：<b>CSV</b> 进 Excel、<b>Markdown</b> 进笔记、<b>APKG</b> 进 Anki、<b>.tex</b> 进 LaTeX。
            导出是纯读取，不改动任何数据。
          </p>
          <div class="toolbar">
            <button id="expCsv">导出 CSV</button>
            <button id="expMd">导出 Markdown</button>
            <button id="expApkg">导出 APKG</button>
            <button id="expTex">导出 .tex</button>
            <span class="spacer" style="flex: 1"></span>
            <label class="field" style="margin: 0">
              <span style="font-size: 12px">范围</span>
              <select id="expScope"><option value="">全部学科</option></select>
            </label>
          </div>
          <p class="note" id="expInfo">—</p>
        </details>
      </section>

      <!-- 审核 -->
`
