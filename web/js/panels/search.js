/** 面板模板：`#panel-search` —— 由 `panels/index.js` 注入，index.html 只留骨架。 */
export default `      <section id="panel-search" hidden>
        <div class="toolbar">
          <div class="search-wrap">
            <input id="seQuery" type="search" placeholder="搜正文、标题、卡片（支持空格分词，如「葡萄糖 变旋」）" />
            <button type="button" class="search-clear" id="seClear" aria-label="清空检索词" hidden>×</button>
          </div>
          <button id="seGo" class="primary">检索</button>
          <span class="note" id="seMeta"></span>
        </div>

        <div class="toolbar">
          <div class="seg" role="group" aria-label="学科范围">
            <button id="seScopeAll" aria-pressed="true">全部学科</button>
            <button id="seScopeOne" aria-pressed="false">当前学科</button>
          </div>
          <span class="spacer" style="flex: 1"></span>
          <span class="note" id="seIndex"></span>
          <button id="seRebuild">重建索引</button>
        </div>

        <p class="note" id="seHint">索引只覆盖教材/笔记/课件（canonical 与 supplement），废稿不入库；卡片始终实时匹配。</p>
        <ul class="hitlist" id="seHits"></ul>
        <p class="note" id="seEmpty" hidden></p>
      </section>
`
