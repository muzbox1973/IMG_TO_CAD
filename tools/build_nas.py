"""NAS(시놀로지 Web Station) 업로드용 zip 생성: dist/pdf2cad_NAS_upload.zip
zip 안의 pdf/, PDF/ 를 NAS 의 /web 에 압축 해제하면 http://NAS/pdf , http://NAS/PDF 로 접속됩니다."""
import os, zipfile
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)
files = ['index.html', 'manual.html', 'style.css', 'docs/screen.png', 'assets/logo.jpg']
for d in ['src', 'vendor']:
    for root, _, fs in os.walk(d):
        files += [os.path.join(root, f).replace('\\', '/') for f in fs]
redir = '<!DOCTYPE html><html lang="ko"><head><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=/pdf/"><title>PDF to CAD</title></head><body><a href="/pdf/">PDF to CAD 열기</a></body></html>\n'
os.makedirs('dist', exist_ok=True)
out = 'dist/pdf2cad_NAS_upload.zip'
with zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED) as z:
    for f in files: z.write(f, 'pdf/' + f)
    z.writestr('PDF/index.html', redir)
print(out, len(files), os.path.getsize(out))
