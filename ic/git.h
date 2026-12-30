// A process handles one repository. Copy all borrowed libgit2 data into
// IC-owned buffers before releasing objects. No shell or credential helpers.
#include <git2.h>
static git_repository *local_repo;
static git_index *source_index;
static int git_started;
static void close_git(void) {
  git_index_free(source_index);
  git_repository_free(local_repo);
  git_libgit2_shutdown();
}
static int32_t ic_open_git(IcStr path) {
  char p[4096];
  if (host_path(path,p,sizeof p)) return -1;
  if (!git_started) {
    if (git_libgit2_init()<0) return -1;
    // The explicit root must never be redirected by GIT_DIR or GIT_WORK_TREE.
    // Honor the system-config opt-out separately from OPEN_FROM_ENV.
    const char *flag=getenv("GIT_CONFIG_NOSYSTEM");
    int disabled=0;
    if (flag && (git_config_parse_bool(&disabled,flag)<0 ||
        (disabled && git_libgit2_opts(GIT_OPT_SET_SEARCH_PATH,GIT_CONFIG_LEVEL_SYSTEM,"")<0))) {
      git_libgit2_shutdown();
      return -1;
    }
    atexit(close_git);
    git_started=1;
  }
  git_repository_free(local_repo);
  local_repo=NULL;
  return git_repository_open_ext(&local_repo,p,GIT_REPOSITORY_OPEN_NO_SEARCH,NULL);
}
// Open once on the first ignored path in each discovery pass. A long-lived
// server must see staging changes even when no file contents changed.
static int32_t ic_source_index(IcStr root) {
  git_index_free(source_index);
  source_index=NULL;
  if (ic_open_git(root)) return 0;
  if (git_repository_index(&source_index,local_repo)) return -1;
  // A case-folded lookup can accept a different ignored sibling on disk.
  int caps=git_index_caps(source_index);
  if ((caps & GIT_INDEX_CAPABILITY_IGNORE_CASE) &&
      git_index_set_caps(source_index,caps & ~GIT_INDEX_CAPABILITY_IGNORE_CASE)) return -1;
  return 1;
}
static int32_t ic_tracked_path(IcStr path,int32_t directory) {
  char p[4097];
  if (!source_index || host_path(path,p,sizeof p-1)) return 0;
  if (!directory) return git_index_find(NULL,source_index,p)==0;
  p[path.len]='/';
  p[path.len+1]=0;
  return git_index_find_prefix(NULL,source_index,p)==0;
}
static int32_t ic_git_ref(IcStr rev,uint8_t *dst) {
  char ref[4096];
  git_object *obj=NULL, *commit=NULL;
  if (!local_repo || host_path(rev,ref,sizeof ref) ||
      git_revparse_single(&obj,local_repo,ref)) return -1;
  int rc=git_object_peel(&commit,obj,GIT_OBJECT_COMMIT);
  if (!rc) git_oid_tostr((char *)dst,41,git_object_id(commit));
  git_object_free(commit);
  git_object_free(obj);
  return rc;
}
static int32_t ic_git_branch(uint8_t *dst) {
  git_reference *head=NULL;
  if (!local_repo || git_repository_head(&head,local_repo)) return 0;
  const char *name=git_reference_shorthand(head);
  int n=git_reference_is_branch(head) && name && strlen(name)<4096 ? strlen(name) : 0;
  if (n) memcpy(dst,name,n);
  git_reference_free(head);
  return n;
}
static int32_t ic_git_url(IcStr remote,uint8_t *dst) {
  git_remote *r=NULL;
  char name[4096];
  if (!local_repo || host_path(remote,name,sizeof name) || git_remote_lookup(&r,local_repo,name)) return 0;
  const char *url=git_remote_url(r);
  int n=url && strlen(url)<4096 ? strlen(url) : 0;
  if (n) memcpy(dst,url,n);
  git_remote_free(r);
  return n;
}
static int get_tree(git_tree **out,IcStr rev) {
  char name[4096];
  git_object *obj=NULL, *tree=NULL;
  if (host_path(rev,name,sizeof name) || git_revparse_single(&obj,local_repo,name)) return -1;
  int rc=git_object_peel(&tree,obj,GIT_OBJECT_TREE);
  *out=(git_tree *)tree;
  git_object_free(obj);
  return rc;
}
static int32_t ic_git_diff(IcStr base,IcStr head,uint8_t *out,int32_t cap) {
  git_tree *a=NULL, *b=NULL;
  git_diff *diff=NULL;
  git_diff_options opts=GIT_DIFF_OPTIONS_INIT;
  int n=-1;
  if (!local_repo || get_tree(&a,base)) goto done;
  if (head.len) {
    if (get_tree(&b,head) || git_diff_tree_to_tree(&diff,local_repo,a,b,&opts)) goto done;
  } else {
    opts.flags |= GIT_DIFF_INCLUDE_UNTRACKED|GIT_DIFF_RECURSE_UNTRACKED_DIRS;
    if (git_diff_tree_to_workdir_with_index(&diff,local_repo,a,&opts)) goto done;
  }
  n=0;
  for (size_t i=0;i<git_diff_num_deltas(diff);i++) {
    const git_diff_delta *d=git_diff_get_delta(diff,i);
    const char *p=d->status==GIT_DELTA_DELETED ? d->old_file.path : d->new_file.path;
    if (!p || strlen(p)+2>(size_t)(cap-n)) { n=-1; break; }
    out[n++]=git_diff_status_char(d->status);
    memcpy(out+n,p,strlen(p)+1);
    n+=strlen(p)+1;
  }
done:
  git_diff_free(diff);
  git_tree_free(a);
  git_tree_free(b);
  return n;
}
static int32_t ic_tag_head(IcStr name,IcStr title,IcStr expected) {
  char tag[256], msg[4096],hex[41];
  git_object *head=NULL;
  git_signature *sig=NULL;
  git_oid oid;
  int rc=-1;
  if (!local_repo || host_path(name,tag,sizeof tag) || host_path(title,msg,sizeof msg) ||
      host_path(expected,hex,sizeof hex) || git_revparse_single(&head,local_repo,"HEAD")) return -1;
  if (!git_oid_strcmp(git_object_id(head),hex) && !git_signature_default(&sig,local_repo))
    rc=git_tag_create(&oid,local_repo,tag,head,sig,msg,0);
  git_signature_free(sig);
  git_object_free(head);
  return rc;
}
static int32_t ic_write_new(IcStr path,IcStr body) {
  char p[4096];
  if (host_path(path,p,sizeof p)) return -1;
  int fd=open(p,O_CREAT|O_WRONLY|O_NOFOLLOW|O_EXCL,0600);
  if (fd<0) return -1;
  ssize_t n=write(fd,body.data,body.len);
  int rc=close(fd);
  return n==body.len && !rc ? 0 : -1;
}
static int32_t ic_merge_base(IcStr base,IcStr head,uint8_t *out) {
  uint8_t a[41], b[41];
  git_oid first,second,common;
  if(ic_git_ref(base,a) || ic_git_ref(head,b) ||
     git_oid_fromstr(&first,(char *)a) || git_oid_fromstr(&second,(char *)b) ||
     git_merge_base(&common,local_repo,&first,&second)) return -1;
  git_oid_tostr((char *)out,41,&common);
  return 0;
}

// Git porcelain reports the staged and unstaged states separately, even
// when the working copy matches HEAD. A tree diff loses that information.
struct status_path { const char *path; int deleted; };
static const char path_order[]=" _-,;:!?.'()[]{}@/&#%+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz";
static int portable_order(const void *a,const void *b) {
  const char *x=((const struct status_path *)a)->path,*y=((const struct status_path *)b)->path;
  int tie=0;
  for (;*x && *y;x++,y++) {
    if (*x==*y) continue;
    int s=(*x>='A' && *x<='Z') ? *x+32 : *x;
    int t=(*y>='A' && *y<='Z') ? *y+32 : *y;
    if (s!=t) return strchr(path_order,s)-strchr(path_order,t);
    if (!tie) tie=*y-*x;
  }
  return *x==*y ? tie : *x-*y;
}
static int32_t ic_status_paths(uint8_t *out,int32_t cap) {
  git_status_options opts=GIT_STATUS_OPTIONS_INIT;
  git_status_list *list=NULL;
  struct status_path *paths=NULL;
  int result=-1,used=0;
  opts.flags=GIT_STATUS_OPT_INCLUDE_UNTRACKED|GIT_STATUS_OPT_RECURSE_UNTRACKED_DIRS|
             GIT_STATUS_OPT_RENAMES_HEAD_TO_INDEX;
  if (!local_repo || git_status_list_new(&list,local_repo,&opts)) goto done;
  size_t count=git_status_list_entrycount(list);
  if (count>20000 || !(paths=calloc(count+1,sizeof *paths))) goto done;
  for(size_t i=0;i<count;i++) {
    const git_status_entry *entry=git_status_byindex(list,i);
    if (!entry || (entry->status&GIT_STATUS_CONFLICTED)) goto done;
    const git_diff_delta *d=entry->index_to_workdir ? entry->index_to_workdir : entry->head_to_index;
    if (!d || !d->new_file.path) goto done;
    const char *p=d->new_file.path;
    for (const char *s=p;*s;s++)
      if (!(*s>='A' && *s<='Z') && !strchr(path_order,*s)) goto done;
    paths[i]=(struct status_path){p,d->status==GIT_DELTA_DELETED};
  }
  qsort(paths,count,sizeof *paths,portable_order);
  for(size_t i=0;i<count;i++) {
    const char *p=paths[i].path;
    size_t size=strlen(p)+1;
    if ((i && !strcmp(paths[i-1].path,p)) || size+1>(size_t)(cap-used)) goto done;
    out[used++]=paths[i].deleted;
    memcpy(out+used,p,size);
    used+=size;
  }
  result=used;
done:
  free(paths);
  git_status_list_free(list);
  return result;
}

// A tree diff can hide an index-only change when the worktree was
// subsequently restored. Release decisions require both status columns.
static int32_t ic_changed_count(int32_t recurse) {
  git_status_options opts=GIT_STATUS_OPTIONS_INIT;
  git_status_list *list=NULL;
  opts.flags=GIT_STATUS_OPT_INCLUDE_UNTRACKED|GIT_STATUS_OPT_RENAMES_HEAD_TO_INDEX;
  if(recurse) opts.flags|=GIT_STATUS_OPT_RECURSE_UNTRACKED_DIRS;
  if(!local_repo || git_status_list_new(&list,local_repo,&opts)) return -1;
  size_t count=git_status_list_entrycount(list);
  git_status_list_free(list);
  return count>INT32_MAX?-1:(int32_t)count;
}
static int32_t ic_release_time(uint8_t *out) {
  time_t now=time(NULL);
  struct tm utc;
  return gmtime_r(&now,&utc)?strftime((char*)out,17,"%Y%m%dT%H%M%SZ",&utc):0;
}
