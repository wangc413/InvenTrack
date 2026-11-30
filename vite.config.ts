import react from '@vitejs/plugin-react'
import { defineConfig, type Plugin } from 'vite'

// 与 src/lib/sharecode.ts 的兜底值保持一致
const FALLBACK_SHARECODE = '7OKMF6TKZ7'

/**
 * 构建时把 index.html 里的本地静态资源标签，改成运行时动态注入并逐个补上 sharecode。
 *
 * 网关靠 sharecode 下发 __wb_rsc Cookie 放行后续请求；手机端从主屏 PWA / SW 缓存
 * 启动或 Cookie 被清时，相对路径的 ./assets/*.js 会全部 403，页面永远卡在首屏占位。
 * 让资源 URL 自带 sharecode 后，网关会在这些响应里重新 Set-Cookie，形成自愈闭环。
 * 只在生产构建生效，开发服务器保持原样。
 */
function sharecodeAssets(): Plugin {
  return {
    name: 'sharecode-assets',
    apply: 'build',
    enforce: 'post',
    transformIndexHtml(html) {
      type Item = { tag: string; attrs: [string, string][]; urlAttr: string; url: string }
      const items: Item[] = []
      const parseAttrs = (s: string): [string, string][] => {
        const out: [string, string][] = []
        const re = /([\w:-]+)(?:\s*=\s*"([^"]*)")?/g
        let m: RegExpExecArray | null
        while ((m = re.exec(s))) out.push([m[1], m[2] ?? ''])
        return out
      }

      let out = html
      // 构建产物的入口：<script type="module" crossorigin src="./assets/xxx.js"></script>
      out = out.replace(
        /<script([^>]*?)\ssrc="(\.\/[^"]+)"([^>]*)>\s*<\/script>/g,
        (_f, before: string, url: string, after: string) => {
          items.push({ tag: 'script', attrs: parseAttrs(`${before} ${after}`), urlAttr: 'src', url })
          return ''
        },
      )
      // css / modulepreload / manifest / 图标等
      out = out.replace(
        /<link([^>]*?)\shref="(\.\/[^"]+)"([^>]*?)\/?>/g,
        (_f, before: string, url: string, after: string) => {
          items.push({ tag: 'link', attrs: parseAttrs(`${before} ${after}`), urlAttr: 'href', url })
          return ''
        },
      )
      if (items.length === 0) return out

      // link（尤其 modulepreload / stylesheet）先注入
      items.sort((a, b) => (a.tag === b.tag ? 0 : a.tag === 'link' ? -1 : 1))

      const inject = `<script>
;(function(){
  var sc = new URLSearchParams(location.search).get('sharecode') || ${JSON.stringify(FALLBACK_SHARECODE)};
  var q = 'sharecode=' + encodeURIComponent(sc);
  var items = ${JSON.stringify(items)};
  items.forEach(function(it){
    var e = document.createElement(it.tag);
    it.attrs.forEach(function(a){
      if (a[0] && a[0] !== it.urlAttr && !e.hasAttribute(a[0])) e.setAttribute(a[0], a[1]);
    });
    e.setAttribute(it.urlAttr, it.url + (it.url.indexOf('?') >= 0 ? '&' : '?') + q);
    document.head.appendChild(e);
  });
})();
</script>`
      return out.replace('</head>', `${inject}\n  </head>`)
    },
  }
}

export default defineConfig({
  base: './',
  plugins: [react(), sharecodeAssets()],
  build: {
    target: 'es2019',
    chunkSizeWarningLimit: 1200,
  },
  server: {
    host: '0.0.0.0',
    port: Number(process.env.PORT) || 5173,
    allowedHosts: true,
  },
  preview: {
    host: '0.0.0.0',
    port: Number(process.env.PORT) || 4173,
    allowedHosts: true,
  },
})
