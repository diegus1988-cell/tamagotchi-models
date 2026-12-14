#!/usr/bin/env python3
import re, json, sys
from pathlib import Path

def check(wk,js):
    catalog=re.search(r'const SHELTER_PRODUCTS=Object.freeze\(\{(.*?)\}\);',wk,re.S)[1]
    server=dict(re.findall(r"^\s*(\w+):\{[^\n]*?category:'([^']+)'",catalog,re.M))
    def entries(name):
     m=re.search(r'const '+name+r'=(?:Object\.freeze\()?\{(.*?)\}(?:\))?;',js,re.S)
     assert m,name
     return {k:v for k,v in re.findall(r"(?:^|,)\s*(\w+):\{([^\n}]*)}",m[1],re.M)}
    client={}
    for name,cat in [('DINO_SHOP_PACKS','supplies'),('DINO_SHOP_VEHICLES','vehicle'),('DINO_WARDROBE','clothing'),('LUXURY_SHELTERS','refuge'),('SHELTER_DECOR','design'),('DINO_NURSERY_COSMETICS','nursery'),('DINO_HOUSE_SIGN','sign')]:
     for id,props in entries(name).items():
      if id=='scooter' or name=='SHELTER_DECOR' and 'paid:true' not in props:continue
      assert id not in client,id
      client[id]=cat
    # Some tiny catalog objects are single-line; the same matcher covers their opening declaration line.
    assert server==client,(sorted(set(server)-set(client)),sorted(set(client)-set(server)),server,client)
    return server

if __name__=="__main__":
    worker, game=sys.argv[1:]
    print(json.dumps(check(Path(worker).read_text(),Path(game).read_text()),sort_keys=True,ensure_ascii=False))
