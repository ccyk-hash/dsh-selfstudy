/** 面板模板：`#panel-cards` —— 由 `panels/index.js` 注入，index.html 只留骨架。 */
export default `      <section id="panel-cards" hidden>
        <div class="toolbar">
          <div class="search-wrap">
            <input type="search" id="cardSearch" placeholder="搜索正面/背面…" />
            <button type="button" class="search-clear" id="cardClear" aria-label="清空搜索词" hidden>×</button>
          </div>
          <select id="cardAudit">
            <option value="">全部审核态</option>
            <option value="pending">待审核</option>
            <option value="ok">已通过</option>
            <option value="rejected">已拒绝</option>
          </select>
          <button id="cardSearchBtn">筛选</button>
          <button class="primary" id="cardNewBtn">新建卡片</button>
          <span class="spacer"></span>
          <span class="note" id="cardCount"></span>
        </div>
        <div class="tablewrap">
          <table>
            <thead>
              <tr>
                <th style="width: 32%">正面</th><th>背面</th>
                <th style="width: 80px">审核</th><th style="width: 64px">S</th>
                <th style="width: 108px">操作</th>
              </tr>
            </thead>
            <tbody id="cardRows"></tbody>
          </table>
        </div>
        <div class="pager">
          <button id="prevPage">上一页</button>
          <span class="note" id="pageInfo"></span>
          <button id="nextPage">下一页</button>
        </div>

        <details class="selfcheck" id="selfcheck">
          <summary>渲染自检（离线 KaTeX / mhchem / SMILES）</summary>
          <div class="row"><div class="k">行内公式</div><div class="md" id="sc1"></div></div>
          <div class="row"><div class="k">\\ce 化学式</div><div class="md" id="sc2"></div></div>
          <div class="row"><div class="k">SMILES 结构式</div><div class="md" id="sc3"></div></div>
        </details>
      </section>
      <!-- 资料 -->
`
