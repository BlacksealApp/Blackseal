import AppKit
import ApplicationServices

// A single process owns a short-lived set of AX references. No pixel capture or synthesized mouse events.
typealias JSON = [String:Any]
struct Problem: Error {let text:String;init(_ text:String){self.text=text}}
func attr(_ e:AXUIElement,_ name:String)->CFTypeRef? {
    var value:CFTypeRef?
    if AXUIElementCopyAttributeValue(e,name as CFString,&value) != .success {return nil}
    return value
}
func field(_ e:AXUIElement,_ name:String)->String {attr(e,name) as? String ?? ""}
func actions(_ e:AXUIElement)->[String] {
    var list:CFArray?
    AXUIElementCopyActionNames(e,&list)
    return list as? [String] ?? []
}
var refs=[Int:AXUIElement]()
var serial=0
func perform(_ a:JSON)throws->JSON {
    guard AXIsProcessTrusted() else {throw Problem("Grant Accessibility to Blackseal, then reconnect.")}
    let op=a["action"] as? String ?? ""
    let apps=NSWorkspace.shared.runningApplications.filter{$0.activationPolicy == .regular}
    if op=="apps" {return ["apps":apps.map{["name":$0.localizedName ?? "", "pid":String($0.processIdentifier)]}]}
    if op=="inspect" {
        let name=a["app"] as? String ?? ""
        guard !name.isEmpty, let app=apps.first(where:{$0.localizedName?.lowercased()==name.lowercased() || String($0.processIdentifier)==name}) else {throw Problem("Choose a running app from apps, by exact name or PID.")}
        let root=AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root,1)
        refs.removeAll()
        var result=[JSON]()
        let query=(a["filter"] as? String ?? "").lowercased()
        var visited=0
        let until=Date().addingTimeInterval(5)
        func walk(_ e:AXUIElement,_ depth:Int) {
            guard depth<30,visited<1800,result.count<160,Date()<until else{return}
            visited+=1
            let role=field(e,"AXRole")
            let sub=field(e,"AXSubrole")
            if sub=="AXSecureTextField" {return}
            let name=[field(e,"AXTitle"),field(e,"AXDescription"),field(e,"AXIdentifier")].first{!$0.isEmpty} ?? ""
            let value=String(field(e,"AXValue").prefix(280))
            if !name.isEmpty || !value.isEmpty || !["AXGroup","AXUnknown","AXSplitGroup","AXScrollArea"].contains(role) {
                if query.isEmpty || (role+" "+name+" "+value).lowercased().contains(query) {
                    serial+=1;refs[serial]=e
                    var row:JSON=["id":serial,"role":role,"depth":depth]
                    if !name.isEmpty {row["label"]=String(name.prefix(180))}
                    if !value.isEmpty {row["value"]=value}
                    let act=actions(e)
                    if !act.isEmpty {row["actions"]=act}
                    var editable:DarwinBoolean=false
                    AXUIElementIsAttributeSettable(e,"AXValue" as CFString,&editable)
                    if editable.boolValue {row["writable"]=true}
                    result.append(row)
                }
            }
            for child in attr(e,"AXChildren") as? [AXUIElement] ?? [] {
                if visited>=1800 || result.count>=160 || Date()>=until {break}
                walk(child,depth+1)
            }
        }
        if a["menu"] as? Bool == true {
            if let menu=attr(root,"AXMenuBar"){walk(menu as! AXUIElement,0)}
        }else{
            let windows=attr(root,"AXWindows") as? [AXUIElement] ?? []
            for win in windows {walk(win,0)}
        }
        return ["elements":result,"truncated":visited>=1800 || result.count>=160 || Date()>=until]
    }
    guard let id=a["id"] as? Int,let el=refs[id] else {throw Problem("Inspect again to get a current element ID.")}
    if field(el,"AXSubrole")=="AXSecureTextField" {throw Problem("Secure fields require the user.")}
    let status:AXError
    if op=="set" {
        guard let text=a["text"] as? String,text.utf8.count<=65536 else {throw Problem("Provide text under 64 KB.")}
        status=AXUIElementSetAttributeValue(el,"AXValue" as CFString,text as CFString)
    } else if op=="press" {
        let act=a["operation"] as? String ?? "AXPress"
        guard actions(el).contains(act) else {throw Problem("Unsupported action. Inspect for actions.")}
        status=AXUIElementPerformAction(el,act as CFString)
    } else {throw Problem("Unsupported action")}
    guard status == .success else {throw Problem("Accessibility error \(status.rawValue). Inspect again.")}
    return ["ok":true]
}
while let line=readLine() {
    var reply:JSON
    do {
        guard let a=try JSONSerialization.jsonObject(with:Data(line.utf8)) as? JSON else {throw Problem("Bad input")}
        reply=try perform(a)
    }catch let p as Problem {reply=["error":p.text]}
    catch {reply=["error":"Invalid request"]}
    if let data=try? JSONSerialization.data(withJSONObject:reply) {FileHandle.standardOutput.write(data+Data([10]))}
}
