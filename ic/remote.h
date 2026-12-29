// Static libgit2 1.9.2 eagerly loads the system CA store, even for a
// local diff. Defer the complete initializer to the one network entry
// point. This single-threaded CLI owns one Git lifetime. Fail before
// creating any remote if the actual TLS initialization fails.
extern int __real_git_openssl_stream_global_init(void);
int __wrap_git_openssl_stream_global_init(void) { return 0; }
static int start_git_tls(void) {
  static int ready;
  if(!ready && __real_git_openssl_stream_global_init()) return -1;
  ready=1;
  return 0;
}

// Build a new anonymous transport for the exact verified GitHub slug. Never
// use pushurl, URL rewrites, helpers, or redirects for authenticated writes.
struct push_guard {
  const char *url;
  int attempts,rejected;
  char branch[4096],tag[256];
  git_oid head,tag_oid;
};
static int give_credential(git_credential **out,const char *url,const char *user,
                           unsigned types,void *payload) {
  struct push_guard *g=payload;
  const char *key=service_token(3);
  if(!key || ++g->attempts>3 || strcmp(g->url,url) || !(types&GIT_CREDENTIAL_USERPASS_PLAINTEXT)) return -1;
  return git_credential_userpass_plaintext_new(out,"x-access-token",key);
}
static int verify_updates(const git_push_update **updates,size_t n,void *payload) {
  struct push_guard *g=payload;
  for(size_t i=0;i<n;i++) {
    const git_push_update *u=updates[i];
    if(!strcmp(u->dst_refname,g->branch) && git_oid_equal(&u->dst,&g->head)) continue;
    if(!strcmp(u->dst_refname,g->tag) && git_oid_equal(&u->dst,&g->tag_oid) &&
       (git_oid_is_zero(&u->src) || git_oid_equal(&u->src,&u->dst))) continue;
    return -1;
  }
  return 0;
}
static int push_status(const char *ref,const char *status,void *payload) {
  if(status) ((struct push_guard*)payload)->rejected=1;
  return 0;
}
static int32_t ic_remote(IcStr slug,IcStr branch,IcStr tag,IcStr expected,int32_t mode,uint8_t *remote_head) {
  char path[4096],url[4200],hex[41];
  if(!local_repo || start_git_tls() || host_path(expected,hex,sizeof hex) ||
     snprintf(path,sizeof path,"/%.*s.git",(int)slug.len,slug.data)>=sizeof path ||
     service_url(4,url,sizeof url,path)) return -1;
  struct push_guard guard={.url=url};
  if(git_oid_fromstr(&guard.head,hex) ||
     snprintf(guard.branch,sizeof guard.branch,"refs/heads/%.*s",(int)branch.len,branch.data)>=sizeof guard.branch ||
     snprintf(guard.tag,sizeof guard.tag,"refs/tags/%.*s",(int)tag.len,tag.data)>=sizeof guard.tag) return -1;
  git_remote_create_options create=GIT_REMOTE_CREATE_OPTIONS_INIT;
  create.repository=local_repo;
  create.flags=GIT_REMOTE_CREATE_SKIP_INSTEADOF|GIT_REMOTE_CREATE_SKIP_DEFAULT_FETCHSPEC;
  const char *ca=getenv("SSL_CERT_FILE");
  if((ca && *ca && git_libgit2_opts(GIT_OPT_SET_SSL_CERT_LOCATIONS,ca,NULL)) ||
     git_libgit2_opts(GIT_OPT_SET_SERVER_CONNECT_TIMEOUT,10000) ||
     git_libgit2_opts(GIT_OPT_SET_SERVER_TIMEOUT,30000)) return -1;
  git_remote *remote=NULL;
  if(git_remote_create_with_opts(&remote,url,&create)) return -1;
  int rc=-1;
  git_remote_callbacks callbacks=GIT_REMOTE_CALLBACKS_INIT;
  callbacks.payload=&guard;
  callbacks.credentials=give_credential;
  callbacks.push_negotiation=verify_updates;
  callbacks.push_update_reference=push_status;
  if(mode==2) {
    git_oid now;
    uint8_t peeled[41];
    IcStr ref=ic_str_view((uint8_t*)guard.tag,strlen(guard.tag));
    if(git_reference_name_to_id(&now,local_repo,guard.branch) || !git_oid_equal(&now,&guard.head) ||
       git_reference_name_to_id(&guard.tag_oid,local_repo,guard.tag) ||
       ic_git_ref(ref,peeled) || memcmp(peeled,hex,40)) goto done;
    char *refs[]={guard.branch,guard.tag};
    git_strarray specs={refs,2};
    git_push_options opts=GIT_PUSH_OPTIONS_INIT;
    opts.callbacks=callbacks;
    opts.follow_redirects=GIT_REMOTE_REDIRECT_NONE;
    if(!git_remote_push(remote,&specs,&opts) && !guard.rejected) rc=0;
  } else {
    git_remote_connect_options opts=GIT_REMOTE_CONNECT_OPTIONS_INIT;
    opts.callbacks=callbacks;
    opts.follow_redirects=GIT_REMOTE_REDIRECT_NONE;
    const git_remote_head **heads;
    size_t count;
    if(git_remote_connect_ext(remote,mode?GIT_DIRECTION_PUSH:GIT_DIRECTION_FETCH,&opts) ||
       git_remote_ls(&heads,&count,remote)) goto done;
    rc=0;
    for(size_t i=0;i<count;i++) {
      const git_remote_head *h=heads[i];
      if(!strcmp(h->name,guard.branch)) {
        git_oid_fmt((char*)remote_head,&h->oid);
        rc=git_oid_equal(&guard.head,&h->oid)?1:
           git_graph_descendant_of(local_repo,&guard.head,&h->oid)==1?2:3;
      } else if(tag.len && !strcmp(h->name,guard.tag) &&
                (git_reference_name_to_id(&guard.tag_oid,local_repo,guard.tag) ||
                 !git_oid_equal(&guard.tag_oid,&h->oid))) {rc=-1; break;}
    }
  }
done:
  git_remote_free(remote);
  return rc;
}
