/** 面板模板：`#panel-stats` —— 由 `panels/index.js` 注入，index.html 只留骨架。 */
export default `      <section id="panel-stats" hidden>
        <div class="toolbar">
          <div class="seg" role="group" aria-label="统计范围">
            <button id="stScopeAll" aria-pressed="true">全部学科</button>
            <button id="stScopeOne" aria-pressed="false">当前学科</button>
          </div>
          <span class="spacer" style="flex: 1"></span>
          <span class="note" id="stScopeNote"></span>
          <button id="stRefresh">刷新</button>
        </div>

        <p class="banner" id="stVerdict" hidden></p>
        <ul class="verdictnotes" id="stVerdictNotes" hidden></ul>

        <div class="chartgrid">
          <figure class="chart">
            <figcaption>复习趋势<span class="note" id="stTrendNote"></span></figcaption>
            <div class="chartbody" id="stTrend"></div>
          </figure>
          <figure class="chart">
            <figcaption>审核构成<span class="note" id="stMixNote"></span></figcaption>
            <div class="chartbody" id="stMix"></div>
          </figure>
          <figure class="chart">
            <figcaption>掌握度分布<span class="note" id="stBucketNote"></span></figcaption>
            <div class="chartbody" id="stBuckets"></div>
          </figure>
          <figure class="chart">
            <figcaption id="stFourthTitle">学科对比</figcaption>
            <div class="chartbody" id="stFourth"></div>
          </figure>
        </div>

        <h2>逐科指标</h2>
        <div class="tablewrap">
          <table>
            <thead>
              <tr>
                <th>学科</th><th style="width: 70px">阶段</th>
                <th style="width: 80px">卡片</th><th style="width: 80px">待审</th>
                <th style="width: 70px">到期</th><th style="width: 90px">掌握率</th>
                <th style="width: 90px">自学</th><th style="width: 70px">错题</th>
              </tr>
            </thead>
            <tbody id="stRows"></tbody>
          </table>
        </div>
        <p class="note" id="stRowsNote"></p>
      </section>

      <!-- 检索 -->
`
