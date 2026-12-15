import json, subprocess, sys
def probe(f):
    j = json.loads(subprocess.run(["ffprobe","-v","error","-show_streams","-show_format","-of","json",f],capture_output=True,text=True).stdout)
    return j
for f in sys.argv[1:]:
    print("==", f.split("/")[-1])
    j = probe(f)
    fmt = j["format"]; import os
    size = int(fmt.get('size', os.path.getsize(f)))
    dur = float(fmt['duration']) if 'duration' in fmt else None   # browser WebM has no duration in its header
    print(f"  container {fmt['format_name']} dur {f'{dur:.2f}s' if dur else 'not stored (normal for browser WebM)'}  size {size/1e6:.2f} MB")
    for s in j["streams"]:
        print(f"  {s['codec_type']}: {s['codec_name']} {s.get('profile','')} {s.get('width','')}x{s.get('height','')} {s.get('sample_rate','')}Hz dur {s.get('duration')}")
    # video frame timing
    out = subprocess.run(["ffprobe","-v","error","-select_streams","v:0","-show_entries","packet=pts_time,flags","-of","csv=p=0",f],capture_output=True,text=True).stdout.split()
    pts = sorted(float(l.split(",")[0]) for l in out if l and l.split(",")[0] not in ("N/A",""))
    if pts:
        d = [b-a for a,b in zip(pts,pts[1:])]
        big = [x for x in d if x > 0.1]
        print(f"  avg bitrate {os.path.getsize(f)*8/(pts[-1]-pts[0]+1e-9)/1e6:.2f} Mbps")
        print(f"  video frames {len(pts)}  span {pts[-1]-pts[0]:.2f}s  fps {len(pts)/(pts[-1]-pts[0]+1e-9):.2f}  max gap {max(d)*1000:.0f}ms  gaps>100ms: {len(big)}")
    # audio continuity
    out = subprocess.run(["ffprobe","-v","error","-select_streams","a:0","-show_entries","packet=pts_time,duration_time","-of","csv=p=0",f],capture_output=True,text=True).stdout.split()
    ap = [tuple(map(float,l.split(",")[:2])) for l in out if l and "N/A" not in l]
    if ap:
        holes = [(b[0]-(a[0]+a[1])) for a,b in zip(ap,ap[1:]) if abs(b[0]-(a[0]+a[1]))>0.005]
        print(f"  audio span {ap[-1][0]+ap[-1][1]-ap[0][0]:.2f}s  holes/overlaps>5ms: {len(holes)}" + (f" (worst {max(holes,key=abs)*1000:.0f}ms)" if holes else ""))
    err = subprocess.run(["ffmpeg","-v","error","-i",f,"-f","null","-"],capture_output=True,text=True).stderr.strip()
    print("  full decode:", "clean" if not err else err[:300])
