// Fixed HTTPS origins. An explicitly trusted loopback replica can be used
// with a private CA. Never follow redirects, forward a proxy or expose keys.
#include <curl/curl.h>
static const char *service_token(int service) {
  const char *token=getenv(service==1?"OPENAI_API_KEY":service==2?"TYPESAFE_API_KEY":"GH_TOKEN");
  if(service==3 && (!token || !*token)) token=getenv("GITHUB_TOKEN");
  if(!token || !*token || strlen(token)>4096) return NULL;
  for(const unsigned char *p=(const unsigned char*)token;*p;p++)
    if(*p<33 || *p>=127) return NULL;
  return token;
}
static int service_url(int service,char *out,size_t cap,const char *path) {
  const char *host=service==1?"api.openai.com":service==2?"api.typesafe.ai":
                   service==3?"api.github.com":"github.com";
  const char *port=getenv(service==1?"CODEXA_OPENAI_LOOPBACK_PORT":
                          service==2?"CODEXA_TYPESAFE_LOOPBACK_PORT":"CODEXA_GITHUB_LOOPBACK_PORT");
  if(port) {
    const char *ca=getenv("SSL_CERT_FILE");
    if(!ca || *ca!='/' || strlen(port)>5 || !*port || strspn(port,"0123456789")!=strlen(port)
       || atoi(port)<1 || atoi(port)>65535) return -1;
    return snprintf(out,cap,"https://%s:%s%s",service==4?"localhost":"127.0.0.1",port,path)>=cap?-1:0;
  }
  return snprintf(out,cap,"https://%s%s",host,path)>=cap?-1:0;
}
struct reply {uint8_t *data;size_t used,cap;};
static size_t append_reply(char *data,size_t size,size_t count,void *payload) {
  struct reply *r=payload;
  size_t n=size*count;
  if(n>r->cap-r->used) return 0;
  memcpy(r->data+r->used,data,n);
  r->used+=n;
  return n;
}
static int32_t last_http_status;
static int32_t ic_status_code(void) { return last_http_status; }
static int32_t ic_https(int32_t service,IcStr route,IcStr body,uint8_t *out,int32_t cap,int32_t timeout) {
  last_http_status=0;
  int patch=service==4;
  if(patch) service=3;
  char path[4096],url[4200];
  const char *key=service_token(service);
  if(!key || host_path(route,path,sizeof path) || path[0]!='/' ||
     service_url(service,url,sizeof url,path) || timeout<=0 || cap<1) return -1;
  static CURL *curl;
  if(!curl) curl=curl_easy_init();
  if(!curl) return -1;
  curl_easy_reset(curl);
  struct curl_slist *headers=curl_slist_append(NULL,"Content-Type: application/json");
  if(!headers) return -1;
  struct reply r={out,0,cap-1};
  long status=0;
  int n=-1;
#define OPTION(k,v) if(curl_easy_setopt(curl,CURLOPT_##k,v)!=CURLE_OK) goto finish_request
  OPTION(URL,url);
  if(patch) {OPTION(CUSTOMREQUEST,"PATCH");}
  OPTION(PROTOCOLS_STR,"https");
  OPTION(PROXY,"");
  OPTION(NOSIGNAL,1L);
  OPTION(TIMEOUT_MS,(long)timeout);
  OPTION(USERAGENT,"Codexa-IC");
  OPTION(HTTPHEADER,headers);
  OPTION(HTTPAUTH,(long)CURLAUTH_BEARER);
  OPTION(XOAUTH2_BEARER,key);
  OPTION(WRITEFUNCTION,append_reply);
  OPTION(WRITEDATA,&r);
  const char *ca=getenv("SSL_CERT_FILE");
  if(ca && *ca) {OPTION(CAINFO,ca);}
  if(body.len) {
    OPTION(POSTFIELDSIZE,(long)body.len);
    OPTION(POSTFIELDS,body.data);
  }
  if(!curl_easy_perform(curl) && !curl_easy_getinfo(curl,CURLINFO_RESPONSE_CODE,&status)
  ) {
    last_http_status=status;
    if(status>=200 && status<300) n=r.used;
  }
finish_request:
  curl_easy_reset(curl);
  curl_slist_free_all(headers);
  return n;
#undef OPTION
}
