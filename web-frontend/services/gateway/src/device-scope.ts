export const cloudflarePath=/^\/cdn-cgi(?:[/?#]|$)/;

// Browser-only bootstrap kept as source text so bundling cannot insert runtime helpers.
export default String.raw`function installDeviceScope(prefix,scopeImageSource=false){
  function scoped(value){
    const u=new URL(value,document.baseURI);
    if(u.origin===location.origin&&${cloudflarePath}.test(u.pathname))return u.href;
    if(u.host===location.host&&['http:','https:','ws:','wss:'].includes(u.protocol)&&!u.pathname.startsWith(prefix+'/'))u.pathname=prefix+u.pathname;
    return u.href;
  }
  const css=value=>String(value).replace(/url\(["']?(\/[^)"']*)["']?\)/g,(_,url)=>'url('+JSON.stringify(scoped(url))+')');
  const styles=new WeakMap();
  for(const Type of [HTMLElement,SVGElement]){
    const descriptor=Object.getOwnPropertyDescriptor(Type.prototype,'style');
    if(!descriptor?.get)continue;
    Object.defineProperty(Type.prototype,'style',{...descriptor,get(){
      const style=descriptor.get.call(this);
      if(!styles.has(style))styles.set(style,new Proxy(style,{
        get(target,key){
          if(key==='setProperty')return (name,value,priority)=>target.setProperty(name,css(value),priority);
          const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
        },
        set(target,key,value){return Reflect.set(target,key,['backgroundImage','background','cssText'].includes(key)?css(value):value,target);}
      }));
      return styles.get(style);
    }});
  }
  const attr=Element.prototype.setAttribute;
  Element.prototype.setAttribute=function(name,value){
    if(name==='style')value=css(value);
    if(['src','href','poster'].includes(name)&&String(value).startsWith('/')&&!String(value).startsWith('//'))value=scoped(value);
    return attr.call(this,name,value);
  };
  if(scopeImageSource){
    const source=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');
    Object.defineProperty(HTMLImageElement.prototype,'src',{
      ...source,set(value){source.set.call(this,scoped(value));}
    });
  }
  const send=window.fetch;
  window.fetch=function(input,init){return send.call(this,input instanceof Request?new Request(scoped(input.url),input):scoped(input),init);};
  const open=XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open=function(method,url,...args){return open.call(this,method,scoped(url),...args);};
  for(const key of ['WebSocket','EventSource']){
    const Native=window[key];
    if(Native)window[key]=new Proxy(Native,{construct(Target,args){args[0]=scoped(args[0]);return Reflect.construct(Target,args);}});
  }
}`;
