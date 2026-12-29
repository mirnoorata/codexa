// Linux host operations absent from the Alpha SDK. IcStr views need not be
// NUL-terminated. No application data formats or query logic live here.
#include <dirent.h>
#include <sys/stat.h>
#include <fcntl.h>
#include <errno.h>
#include <unistd.h>

static int host_path(IcStr s, char *out, int cap) {
  if (s.len < 1 || s.len >= cap || memchr(s.data, 0, s.len)) return -1;
  memcpy(out, s.data, s.len);
  out[s.len] = 0;
  return 0;
}

// Same byte format as ic_dir_list. Report incomplete listings as errors.
// On filesystems without d_type, stat relative to the opened directory.
static int32_t ic_list_entries(IcStr path, uint8_t *dst, int32_t cap) {
  char p[4096];
  if (host_path(path, p, sizeof p)) return -1;
  DIR *dir = opendir(p);
  if (!dir) return -1;
  int n = 0;
  for (;;) {
    errno = 0;
    struct dirent *e = readdir(dir);
    if (!e) {
      if (errno) n = -1;
      break;
    }
    const char *name = e->d_name;
    if (!strcmp(name, ".") || !strcmp(name, "..")) continue;
    int kind = e->d_type;
    if (kind == DT_UNKNOWN) {
      struct stat st;
      if (fstatat(dirfd(dir), name, &st, AT_SYMLINK_NOFOLLOW)) { n = -1; break; }
      kind = S_ISDIR(st.st_mode) ? DT_DIR : S_ISREG(st.st_mode) ? DT_REG : DT_UNKNOWN;
    }
    if (kind != DT_REG && kind != DT_DIR) continue;
    int len = (int)strlen(name) + 1;
    if (len >= cap - n) { n = -1; break; }
    dst[n++] = kind == DT_DIR ? 'd' : 'f';
    memcpy(dst+n, name, len);
    n += len;
  }
  closedir(dir);
  return n;
}

static int read_bounded(int dir, const char *path, uint8_t *dst, int cap) {
  int fd = openat(dir, path, O_RDONLY|O_CLOEXEC|O_NONBLOCK|O_NOFOLLOW);
  if (fd < 0) return -1;
  int n = 0;
  while (n < cap) {
    ssize_t got = read(fd, dst+n, cap-n);
    if (got < 0 && errno == EINTR) continue;
    if (got < 0) { n = -1; break; }
    if (!got) break;
    n += (int)got;
  }
  close(fd);
  return n;
}
static int32_t ic_read_local(IcStr path, uint8_t *dst, int32_t cap) {
  char p[4096];
  return host_path(path, p, sizeof p) ? -1 : read_bounded(AT_FDCWD, p, dst, cap);
}

static int32_t ic_read_document(IcStr path, uint8_t *dst, int32_t cap) {
  char p[4096];
  struct stat st;
  if (host_path(path,p,sizeof p) || lstat(p,&st) || !S_ISREG(st.st_mode)) return -1;
  return read_bounded(AT_FDCWD,p,dst,cap);
}

// Pin the directory during each operation. Never follow a symlink in the
// private cache path, or open an existing file for writing.
static int area_directory(IcStr root, int area, int create) {
  char p[4096];
  if (host_path(root, p, sizeof p)) return -1;
  const int flags = O_DIRECTORY|O_RDONLY|O_CLOEXEC|O_NOFOLLOW;
  int dir = open(p, flags);
  const char *parts[] = {".codex", "cache", "codexa-ic"};
  int depth = area == 0 ? 3 : area == 2 ? 2 : 1;
  if (area == 2) parts[1] = "policies";
  if (area == 3) parts[0] = ".codexa-ic";
  if (area == 4) depth=0;
  if (area == 7) { depth=3; parts[2]="codexa-verification-artifacts"; }
  if (area == 5) parts[0] = ".cursor";
  if (area == 6) { depth=2; parts[0]=".github"; parts[1]="workflows"; }
  for (int i = 0; dir >= 0 && i < depth; i++) {
    if (create && mkdirat(dir, parts[i], 0700) && errno != EEXIST) {
      close(dir);
      return -1;
    }
    int next = openat(dir, parts[i], flags);
    int error = errno;
    close(dir);
    errno = error;
    dir = next;
  }
  return dir;
}
static int safe_leaf(IcStr name, char *out) {
  return host_path(name, out, 80) || (out[0] == '.' && strcmp(out,".mcp.json")) || strchr(out, '/');
}
static int32_t ic_area_read(IcStr root, int area, IcStr name, uint8_t *dst, int32_t cap) {
  char leaf[80];
  // Only ENOENT permits creation. Never mistake a failed read for an empty journal.
  if (safe_leaf(name, leaf)) return -2;
  int dir = area_directory(root, area, 0);
  if (dir < 0) return errno == ENOENT ? -1 : -2;
  struct stat st;
  int n = -2;
  if (fstatat(dir, leaf, &st, AT_SYMLINK_NOFOLLOW)) {
    if (errno == ENOENT) n = -1;
  } else if (S_ISREG(st.st_mode)) {
    n = read_bounded(dir, leaf, dst, cap);
    if (n < 0) n = -2;
  }
  close(dir);
  return n;
}
static int32_t ic_area_publish(IcStr root, int area, IcStr name, const uint8_t *data, int32_t len, int32_t replace) {
  char leaf[80], temp[48];
  if (safe_leaf(name, leaf) || len <= 0) return -1;
  int dir = area_directory(root, area, 1);
  if (dir < 0) return -1;
  snprintf(temp, sizeof temp, ".tmp-%ld", (long)getpid());
  int fd = openat(dir, temp, O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC, 0600);
  if (fd < 0) { close(dir); return -1; }
  int pos = 0, rc = -1;
  while (pos < len) {
    ssize_t wrote = write(fd, data+pos, len-pos);
    if (wrote < 0 && errno == EINTR) continue;
    if (wrote <= 0) break;
    pos += (int)wrote;
  }
  int done = pos == len && fsync(fd) == 0;
  if (!close(fd) && done)
    rc = replace ? renameat(dir, temp, dir, leaf) : linkat(dir, temp, dir, leaf, 0);
  unlinkat(dir, temp, 0);
  close(dir);
  return rc;
}

// Bounded libc byte searches for IC string views, including embedded zeros.
static int32_t ic_byte_index(IcStr s, int32_t byte, int32_t reverse) {
  if (s.len <= 0) return -1;
  const char *hit = reverse ? memrchr(s.data, byte, s.len) : memchr(s.data, byte, s.len);
  return hit ? (int32_t)(hit - s.data) : -1;
}

#include <sys/file.h>
static int32_t ic_lock_area(IcStr root, int area) {
  int dir = area_directory(root,area,1);
  if (dir < 0) return -1;
  if (flock(dir,LOCK_EX)) { close(dir); return -1; }
  return dir;
}
static void ic_unlock_area(int fd) { close(fd); }
static int32_t ic_absolute(IcStr path, uint8_t *out) {
  char p[4096];
  if (host_path(path,p,sizeof p) || !realpath(p,(char *)out)) return -1;
  return strlen((char *)out);
}
#define OPENSSL_SUPPRESS_DEPRECATED
#include <openssl/sha.h>
static SHA256_CTX digest_ctx;
static void ic_hash_begin(void) { SHA256_Init(&digest_ctx); }
static void ic_hash_add(IcStr s) {
  uint64_t length = s.len;
  SHA256_Update(&digest_ctx,(const uint8_t *)&length,sizeof length);
  if (s.len) SHA256_Update(&digest_ctx,(const uint8_t *)s.data,s.len);
}
static void digest_text(unsigned char *digest,uint8_t *out) {
  static const char digits[]="0123456789abcdef";
  for(int i=0;i<32;i++){out[i*2]=digits[digest[i]>>4];out[i*2+1]=digits[digest[i]&15];}
  out[64]=0;
}
static void ic_hash_end(uint8_t *out) {
  unsigned char d[32];
  SHA256_Final(d,&digest_ctx);
  digest_text(d,out);
}
static void ic_sha_text(IcStr s,uint8_t *out) {
  unsigned char d[32];
  SHA256_CTX ctx;
  SHA256_Init(&ctx);
  SHA256_Update(&ctx,(const uint8_t *)s.data,s.len);
  SHA256_Final(d,&ctx);
  digest_text(d,out);
}
static int32_t ic_hash_self(uint8_t *out) {
  int fd=open("/proc/self/exe",O_RDONLY|O_CLOEXEC);
  if (fd<0) return -1;
  SHA256_CTX context;
  SHA256_Init(&context);
  unsigned char buf[65536], d[32];
  ssize_t n;
  while ((n=read(fd,buf,sizeof buf))>0) SHA256_Update(&context,buf,n);
  close(fd);
  if (n<0) return -1;
  SHA256_Final(d,&context);
  digest_text(d,out);
  return 0;
}
#include "git.h"

#include <poll.h>
#include <time.h>
static int64_t monotonic_ms(void) {
  struct timespec t;
  clock_gettime(CLOCK_MONOTONIC,&t);
  return (int64_t)t.tv_sec*1000+t.tv_nsec/1000000;
}
static int32_t ic_bounded_stdin(uint8_t *buf,int32_t cap,int32_t timeout_ms) {
  if (isatty(0)) return 0;
  int64_t deadline=monotonic_ms()+timeout_ms;
  int n=0;
  while (n<cap) {
    int left=deadline-monotonic_ms();
    struct pollfd p={.fd=0,.events=POLLIN};
    if (left<=0 || poll(&p,1,left)<=0) return -1;
    ssize_t r=read(0,buf+n,cap-n);
    if (r<0) return -1;
    if (r==0) return n;
    n+=r;
  }
  return -1;
}
#include "socket.h"
static void ic_copy_at(uint8_t *dst,int32_t offset,IcStr data) {
  if (data.len) memcpy(dst+offset,data.data,data.len);
}
#include "process.h"
// Resolve every component beneath a pinned root, including for snapshots
// that came from another checkout. Reject traversal and symbolic links.
static int32_t ic_read_beneath(IcStr root,IcStr relative,uint8_t *dst,int32_t cap) {
  char path[4096];
  if(host_path(relative,path,sizeof path) || path[0]=='/') return -1;
  int dir=area_directory(root,4,0);
  char *p=path;
  while(dir>=0) {
    char *sep=strchr(p,'/');
    if(sep) *sep=0;
    if(!*p || !strcmp(p,"..") || !strcmp(p,".")) break;
    if(!sep) {
      struct stat st;
      if(fstatat(dir,p,&st,AT_SYMLINK_NOFOLLOW) || !S_ISREG(st.st_mode)) break;
      int n=read_bounded(dir,p,dst,cap);
      close(dir);
      return n;
    }
    int next=openat(dir,p,O_DIRECTORY|O_CLOEXEC|O_NOFOLLOW|O_RDONLY);
    close(dir);
    dir=next;
    p=sep+1;
  }
  if(dir>=0) close(dir);
  return -1;
}
#include "duplex.h"
#include "https.h"
static int64_t ic_now_ms(void) { return monotonic_ms(); }
#include "remote.h"
// Raw file hashes used by the original freshness schema.
static void ic_sha1_text(IcStr s,uint8_t *out) {
  SHA_CTX ctx;
  unsigned char d[SHA_DIGEST_LENGTH];
  static const char digits[]="0123456789abcdef";
  SHA1_Init(&ctx);
  SHA1_Update(&ctx,(const uint8_t *)s.data,s.len);
  SHA1_Final(d,&ctx);
  for(int i=0;i<SHA_DIGEST_LENGTH;i++) {
    out[i*2]=digits[d[i]>>4]; out[i*2+1]=digits[d[i]&15];
  }
}

static int32_t ic_compare_bytes(IcStr a,IcStr b) {
  size_t n=a.len<b.len?a.len:b.len;
  int cmp=n?memcmp(a.data,b.data,n):0;
  return cmp?cmp:(int32_t)a.len-(int32_t)b.len;
}

// Bounded byte-set scan. SSE2 is baseline on the Linux x86-64 target.
#include <emmintrin.h>
static inline int32_t ic_find_four(IcStr s,int32_t at,int32_t end,
                                   int32_t a,int32_t b,int32_t c,int32_t d) {
  const unsigned char *p=(const unsigned char *)s.data;
  if(at<0 || end<at || (size_t)end>s.len) return end;
  while(end-at>=16) {
    __m128i v=_mm_loadu_si128((const __m128i *)(p+at));
    __m128i x=_mm_or_si128(_mm_cmpeq_epi8(v,_mm_set1_epi8(a)),_mm_cmpeq_epi8(v,_mm_set1_epi8(b)));
    __m128i y=_mm_or_si128(_mm_cmpeq_epi8(v,_mm_set1_epi8(c)),_mm_cmpeq_epi8(v,_mm_set1_epi8(d)));
    unsigned mask=_mm_movemask_epi8(_mm_or_si128(x,y));
    if(mask) return at+__builtin_ctz(mask);
    at+=16;
  }
  while(at<end && p[at]!=a && p[at]!=b && p[at]!=c && p[at]!=d) at++;
  return at;
}

static int32_t ic_timestamp(uint8_t *out) {
  time_t now=time(NULL);
  struct tm utc;
  return gmtime_r(&now,&utc)?strftime((char*)out,21,"%Y-%m-%dT%H:%M:%SZ",&utc):0;
}

// Scan 16 overlapping pairs per step. The two loads cover [at-1, at+15].
// Folding bit 5 deliberately admits false positives. IC checks each term.
static inline __m128i ic_pair_candidates(__m128i v,int a,int b,int c,int d) {
  v=_mm_and_si128(v,_mm_set1_epi16(0x5f5f));
  __m128i x=_mm_or_si128(_mm_cmpeq_epi16(v,_mm_set1_epi16(a)),_mm_cmpeq_epi16(v,_mm_set1_epi16(b)));
  __m128i y=_mm_or_si128(_mm_cmpeq_epi16(v,_mm_set1_epi16(c)),_mm_cmpeq_epi16(v,_mm_set1_epi16(d)));
  return _mm_or_si128(x,y);
}
static inline int32_t ic_find_pairs(IcStr s,int32_t at,int a,int b,int c,int d) {
  const unsigned char *p=(const unsigned char *)s.data;
  while(at>0 && at+15<s.len) {
    __m128i even=ic_pair_candidates(_mm_loadu_si128((const __m128i *)(p+at-1)),a,b,c,d);
    __m128i odd=ic_pair_candidates(_mm_loadu_si128((const __m128i *)(p+at)),a,b,c,d);
    unsigned hits=(_mm_movemask_epi8(even)&0x5555u)|(_mm_movemask_epi8(odd)&0xaaaau);
    if(hits) return at+__builtin_ctz(hits);
    at+=16;
  }
  return at;
}
