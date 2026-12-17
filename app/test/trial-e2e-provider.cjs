const fs=require('node:fs')
const path=require('node:path')
const args=process.argv.slice(2)
const cmd=args[0]
if(cmd==='status') console.log('{"logged_in":true}')
else if(cmd==='get-credit-balance') console.log('{"total_remain_amount":300}')
else if(cmd==='generate-video'){
  if(args[args.indexOf('--model')+1]!=='seedance2.0_fast_vision') process.exit(9)
  const reject=args[args.indexOf('--prompt')+1].includes('拒绝样片')
  fs.appendFileSync(path.join(__dirname,'outcomes.jsonl'),JSON.stringify({cmd,reject})+'\n')
  if(reject) console.log('请求返回失败: ret=3')
  else console.log('{"thread_id":"trial-receipt-1","run_id":"trial-receipt-2"}')
}
else if(cmd==='query-result'){
  const thread=args[args.indexOf('--thread-id')+1],run=args[args.indexOf('--run-id')+1]
  fs.appendFileSync(path.join(__dirname,'outcomes.jsonl'),JSON.stringify({cmd,thread,run})+'\n')
  console.log('{"status":"unknown"}')
}
else process.exitCode=9
