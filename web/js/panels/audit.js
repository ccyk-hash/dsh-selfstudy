/** 面板模板：`#panel-audit` —— 由 `panels/index.js` 注入，index.html 只留骨架。 */
export default `      <section id="panel-audit" hidden>
        <div class="toolbar">
          <button class="primary" id="startAudit">进入全屏审核流</button>
          <span class="note" id="auditHint"></span>
        </div>
        <div class="toolbar" id="auditBatchBar" hidden style="margin-top: 8px">
          <select id="auditGroupBy" aria-label="分组维度">
            <option value="chap">按章节</option>
            <option value="src">按来源</option>
          </select>
          <select id="auditGroupValue" aria-label="选择分组" style="max-width: 340px"></select>
          <button id="auditBatchApprove">整批通过</button>
          <span class="note" id="auditBatchInfo"></span>
        </div>
        <div class="tablewrap">
          <table>
            <thead>
              <tr><th style="width: 40%">正面</th><th>背面</th><th style="width: 90px">章节</th><th style="width: 108px">操作</th></tr>
            </thead>
            <tbody id="auditPreview"></tbody>
          </table>
        </div>
      </section>

      <!-- 复习 -->
`
