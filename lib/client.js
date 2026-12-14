window.__ModuleLoader__.load({
  id: 'dsh-selfstudy',
  factory(require) {
    var React = require('react')
    var h = React.createElement

    var PANEL_ID = 'dsh-selfstudy'
    var IFRAME_SRC = '/selfstudy/'
    var NS = 'dsh-selfstudy'

    /** Visible strings: the sidebar label comes from here, never from a literal. */
    var DICTIONARIES = {
      zh: { panel: '自学' },
      en: { panel: 'Self-study' },
    }

    /**
     * Sidebar launcher glyph. The sidebar owns the button, its hit area and its
     * accessible name; this component renders only the icon box, following the
     * host-provided `size` (default 16), and must not attach its own onClick
     * (the row would then fire twice).
     */
    function StudyIcon(props) {
      var size = (props && typeof props.size === 'number') ? props.size : 16
      return h(
        'svg',
        {
          width: size,
          height: size,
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
            width: '100%',
            height: '100%',
            overflow: 'hidden',
            boxSizing: 'border-box',
            display: 'flex',
            flexDirection: 'column',
            minHeight: 0,
          },
        },
        h('iframe', {
          src: IFRAME_SRC,
          title: PANEL_ID,
          style: {
            flex: '1 1 auto',
            width: '100%',
            minHeight: 0,
            border: '0',
            display: 'block',
            background: 'transparent',
          },
        })
      )
    }

    return {
      inject: ['slots', 'locale'],
      apply: function apply(ctx) {
        try {
          // The label is resolved per render, so a language switch relabels the
          // row without a reload; a missing locale service falls back to zh.
          var t = function (key) {
            try {
              return ctx.locale.bind(NS)(key)
            } catch (error) {
              return DICTIONARIES.zh[key] || key
            }
          }

          ctx.effect(
            function () {
              return ctx.locale.register(NS, DICTIONARIES)
            },
            'dsh-selfstudy: dictionaries'
          )

          ctx.effect(
            function () {
              return ctx.slots.inject('sidebar.panellist', function () {
                return ctx.slots.register(
                  {
                    name: 'sidebar.panellist',
                    id: PANEL_ID,
                    order: 40,
                    locale: NS,
                    label: function () {
                      return t('panel')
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
                    locale: NS,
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
