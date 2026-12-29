const {build} = require('esbuild')
const apiOnly = {
  name:'api-only',
  setup(builder) {
    builder.onResolve({filter:/^embedded:site$/}, () => ({path:'site',namespace:'embedded'}))
    builder.onLoad({filter:/.*/,namespace:'embedded'}, () => ({loader:'json',contents:'{}'}))
  }
}
build({
  entryPoints:['src/worker.ts'], bundle:true, platform:'browser', target:'es2022',
  format:'esm', minify:true, legalComments:'eof', outfile:'dist/server/index.js',
  define:{'process.env.NODE_ENV':'"production"',global:'globalThis'},
  inject:['./src/globals.ts'], plugins:[apiOnly], logLevel:'warning',
}).catch(()=>process.exitCode=1)
