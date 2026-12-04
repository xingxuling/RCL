import { decodeUtf8, readUtf8File } from './utf8-file.mjs';
const [endpoint,token,route,file]=process.argv.slice(2);
if(!/^http:\/\/127\.0\.0\.1:[0-9]+$/u.test(endpoint??''))throw new Error('RCL_HTTP_LOOPBACK_REQUIRED');
const response=await fetch(endpoint+route,{method:route==='/health'?'GET':'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
  ...(file?{body:readUtf8File(file,'RCL_HTTP_REQUEST_UTF8_INVALID')}:{}) ,signal:AbortSignal.timeout(60_000)});
const text = decodeUtf8(Buffer.from(await response.arrayBuffer()), 'RCL_HTTP_RESPONSE_UTF8_INVALID');
const body = JSON.parse(text.startsWith('\uFEFF') ? text.slice(1) : text);
console.log(JSON.stringify({...body,httpStatus:response.status}));
if(!response.ok||!body.ok)process.exitCode=1;
