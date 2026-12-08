window.__ModuleLoader__.load({
  id: 'dsh-selfstudy',
  factory(require) {
    var React = require('react')
    var h = React.createElement

    var PANEL_ID = 'dsh-selfstudy'
    var IFRAME_SRC = '/selfstudy/'
    var PANEL_LABEL = '自学'

    /**
     * Sidebar launcher glyph. The sidebar owns the button, its hit area and its
     * accessible name; this component renders only the 16x16 box and must not
     * attach its own onClick (the row would then fire twice).
     */
    function StudyIcon() {
      return h(
        'svg',
        {
          width: 16,
          height: 16,
          viewBox: '0 0 16 16',
          'data-dsh-panel-entry': PANEL_ID,
          'aria-hidden': 'true',
          focusable: 'false',
          style: { display: 'block' },
        },
        h('path', {
          d: 'M2.5 2.2h4.1c.55 0 1 .45 1 1v9.6c0-.5-.45-.9-1-.9H2.5z',
          fill: 'currentColor',
          opacity: 0.55,
        }),
        h('path', {
          d: 'M13.5 2.2H9.4c-.55 0-1 .45-1 1v9.6c0-.5.45-.9 1-.9h4.1z',
          fill: 'currentColor',
        })
      )
    }

    /**
     * Main-column page. The study desk itself is a same-origin iframe so its
     * stylesheet, fonts and KaTeX build can never leak into the host chrome.
     */
    function StudyPage() {
      return h(
        'div',
        {
          style: {
            paddingTop: 'var(--dsh-frame-top-clearance, 0px)',
            height: '100%',
            boxSizing: 'border-box',
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
          },
        },
        h('iframe', {
          src: IFRAME_SRC,
          title: PANEL_LABEL,
          style: {
            flex: '1 1 auto',
            width: '100%',
            minHeight: 0,
            border: '0',
            display: 'block',
            background: 'transparent',
            colorScheme: 'normal',
          },
        })
      )
    }

    return {
      inject: ['slots'],
      apply: function apply(ctx) {
        try {
          ctx.effect(
            function () {
              return ctx.slots.inject('sidebar.panellist', function () {
                return ctx.slots.register(
                  {
                    name: 'sidebar.panellist',
                    id: PANEL_ID,
                    order: 40,
                    label: function () {
                      return PANEL_LABEL
                    },
                  },
                  StudyIcon
                )
              })
            },
            'dsh-selfstudy: sidebar entry'
          )

          ctx.effect(
            function () {
              return ctx.slots.inject('main', function () {
                return ctx.slots.register(
                  {
                    name: 'main',
                    key: PANEL_ID,
                  },
                  StudyPage
                )
              })
            },
            'dsh-selfstudy: main panel'
          )
        } catch (error) {
          // A throw here fails the host's all-or-nothing boot gate and leaves the
          // window on its loading screen, so the plugin degrades to "no entry".
          console.error('[dsh-selfstudy] client apply failed', error)
        }
      },
    }
  },
})
