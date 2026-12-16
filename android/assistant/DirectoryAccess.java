package dev.tunnelremote.assistant;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.util.Base64;
import android.webkit.JavascriptInterface;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import java.util.concurrent.*;
import org.json.*;

// Resolve each path component by name under a user-selected SAF tree.
// The grant is never persisted. A private part survives a lost connection.
final class DirectoryAccess {
    static final int TREE=23;
    private static final int BLOCK=24576;
    private static final String[] COLUMNS={Document.COLUMN_DOCUMENT_ID,Document.COLUMN_DISPLAY_NAME,
        Document.COLUMN_MIME_TYPE,Document.COLUMN_SIZE,Document.COLUMN_LAST_MODIFIED};
    private final AssistantActivity owner;
    private final ExecutorService worker=Executors.newSingleThreadExecutor();
    private volatile Uri tree;
    private volatile int generation;
    private int picking=-1;
    private ContentResolver resolver(){return owner.getContentResolver();}
    DirectoryAccess(AssistantActivity owner){this.owner=owner;}

    @JavascriptInterface public void choose(){
        owner.runOnUiThread(()->{
            if(!owner.foregroundUnlocked())return;
            picking=generation;
            try{owner.document(new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE),TREE);}
            catch(RuntimeException e){owner.emit("fileNotice","Выбор папки недоступен.");}
        });
    }
    void selected(int status,Intent data){
        if(picking!=generation || status!=Activity.RESULT_OK || data==null)return;
        Uri uri=data.getData();
        if(uri==null || !"content".equals(uri.getScheme()) || !DocumentsContract.isTreeUri(uri))return;
        generation++;
        tree=uri;
        String id=DocumentsContract.getTreeDocumentId(uri);
        owner.emit("managerRoot",id.substring(Math.max(id.lastIndexOf(':'),id.lastIndexOf('/'))+1));
    }
    @JavascriptInterface public void revokePending(){generation++;}
    @JavascriptInterface public void reset(){generation++;tree=null;}
    void destroy(){reset();worker.shutdownNow();}
    @JavascriptInterface public void request(String key,String json){
        final Uri root=tree;
        final int epoch=generation;
        if(!key.matches("[0-9]+")||json.length()>45000||worker.isShutdown())return;
        worker.execute(()->{
            JSONObject response=new JSONObject();
            try{
                response.put("key",key);
                require(root!=null && epoch==generation,"denied");
                response.put("value",operate(root,new JSONObject(json),epoch));
            }catch(Exception e){
                try{response.put("error",e instanceof Failure?e.getMessage():"io");}catch(Exception ignored){}
            }
            owner.runOnUiThread(()->owner.emit("managerData",response.toString()));
        });
    }
    static class Failure extends IOException{Failure(String code){super(code);}}
    static void require(boolean ok,String message)throws Failure{if(!ok)throw new Failure(message);}
    static boolean safe(String name){
        return name!=null && name.length()>0 && name.length()<=180 && name.equals(name.trim()) &&
            !name.endsWith(".") && !name.toLowerCase(Locale.ROOT).startsWith(".tunnel-") &&
            !name.matches(".*[\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}<>:\"/\\\\|?*].*") &&
            !name.matches("(?i)^(con|nul|prn|aux|com[0-9¹²³]|lpt[0-9¹²³]|conin\\$|conout\\$) *(\\..*)?$");
    }
    static class Entry{
        final Uri uri;
        final String name;
        final boolean dir;
        final long size,modified;
        Entry(Uri root,Cursor c){
            uri=DocumentsContract.buildDocumentUriUsingTree(root,c.getString(0));
            name=c.getString(1);
            dir=Document.MIME_TYPE_DIR.equals(c.getString(2));
            size=dir?0:c.isNull(3)?-1:c.getLong(3);
            modified=c.isNull(4)?0:c.getLong(4);
        }
        JSONObject info()throws Exception{
            return new JSONObject().put("name",name).put("dir",dir).put("size",size).put("modified",modified);
        }
    }
    SortedMap<String,Entry> children(Uri parent)throws Exception{
        Uri uri=DocumentsContract.buildChildDocumentsUriUsingTree(parent,DocumentsContract.getDocumentId(parent));
        SortedMap<String,Entry> entries=new TreeMap<>();
        try(Cursor c=resolver().query(uri,COLUMNS,null,null,null)){
            require(c!=null,"missing");
            while(c.moveToNext()){
                Entry e=new Entry(parent,c);
                if(safe(e.name))require(entries.put(e.name,e)==null,"invalid");
            }
        }
        return entries;
    }
    static String hex(byte[] bytes){
        StringBuilder s=new StringBuilder();
        for(byte b:bytes)s.append(String.format(Locale.ROOT,"%02x",b&255));
        return s.toString();
    }
    static String checksum(InputStream stream)throws Exception{
        MessageDigest hash=MessageDigest.getInstance("SHA-256");
        byte[] buffer=new byte[65536];
        try(InputStream in=stream){
            long total=0;
            for(int n;(n=in.read(buffer))!=-1;){
                total+=n;
                require(total<=FileExchange.LIMIT,"large");
                hash.update(buffer,0,n);
            }
        }
        return hex(hash.digest());
    }
    JSONObject operate(Uri root,JSONObject q,int epoch)throws Exception{
        String kind=q.getString("kind"),path=q.getString("path");
        Uri parent=DocumentsContract.buildDocumentUriUsingTree(root,DocumentsContract.getTreeDocumentId(root));
        String[] parts=path.isEmpty()?new String[0]:path.split("/",-1);
        require(parts.length<=32 && path.length()<=1024,"invalid");
        String name=null;
        Entry item=null;
        for(int i=0;i<parts.length;i++){
            name=parts[i];
            require(safe(name),"invalid");
            item=children(parent).get(name);
            if(i+1<parts.length){
                require(item!=null&&item.dir,"missing");
                parent=item.uri;
            }
        }
        JSONObject out=new JSONObject();
        require(epoch==generation,"closed");
        if(kind.equals("list")){
            require(name==null || item!=null&&item.dir,"missing");
            int start=q.getInt("start"),index=0;
            JSONArray entries=new JSONArray();
            for(Entry entry:children(name==null?parent:item.uri).values()){
                if(index++<start)continue;
                if(entries.length()==24)break;
                entries.put(entry.info());
            }
            return out.put("entries",entries).put("more",index>start+24);
        }
        require(name!=null,"invalid");
        if(kind.equals("mkdir")){
            if(item!=null)require(item.dir,"exists");
            else require(DocumentsContract.createDocument(resolver(),parent,Document.MIME_TYPE_DIR,name)!=null,"io");
            return out;
        }
        if(kind.equals("delete")){
            require(item!=null,"missing");
            if(item.dir){
                Uri uri=DocumentsContract.buildChildDocumentsUriUsingTree(item.uri,DocumentsContract.getDocumentId(item.uri));
                try(Cursor c=resolver().query(uri,new String[]{Document.COLUMN_DOCUMENT_ID},null,null,null)){
                    require(c!=null&&!c.moveToFirst(),"notEmpty");
                }
            }
            require(epoch==generation && DocumentsContract.deleteDocument(resolver(),item.uri),"io");
            return out;
        }
        if(kind.equals("rename")){
            String next=q.getString("name");
            require(item!=null && safe(next),"invalid");
            require(!children(parent).containsKey(next),"exists");
            require(epoch==generation && DocumentsContract.renameDocument(resolver(),item.uri,next)!=null,"io");
            return out;
        }
        if(kind.equals("stat") || kind.equals("read")){
            require(item!=null,"missing");
            if(kind.equals("stat")&&item.dir)return out.put("dir",true);
            require(!item.dir && item.size>=0 && item.size<=FileExchange.LIMIT,"large");
            InputStream stream=resolver().openInputStream(item.uri);
            if(kind.equals("stat"))return out.put("dir",false).put("size",item.size).put("hash",checksum(stream));
            try(DataInputStream in=new DataInputStream(stream)){
                long offset=q.getLong("offset");
                require(offset>=0 && offset<=item.size,"invalid");
                byte[] bytes=new byte[(int)Math.min(BLOCK,item.size-offset)];
                for(long n=offset;n>0;){
                    long step=in.skip(n);
                    require(step>0,"io");
                    n-=step;
                }
                in.readFully(bytes);
                return out.put("data",Base64.encodeToString(bytes,Base64.NO_WRAP));
            }
        }
        long size=q.getLong("size");
        String hash=q.getString("hash");
        require(size>=0 && size<=FileExchange.LIMIT && hash.matches("[a-f0-9]{64}"),"invalid");
        String key=hex(MessageDigest.getInstance("SHA-256").digest((root+"\n"+path+"\n"+size+hash).getBytes(StandardCharsets.UTF_8)));
        File part=new File(owner.getCacheDir(),"manager-"+key+".part");
        if(kind.equals("discard")){part.delete();return out;}
        if(item!=null){
            require(kind.equals("begin")&&!item.dir&&item.size==size&&checksum(resolver().openInputStream(item.uri)).equals(hash),"exists");
            return out.put("offset",size).put("complete",true);
        }
        if(kind.equals("begin")){
            if(!part.exists())require(part.createNewFile(),"io");
            return out.put("offset",part.length());
        }
        require(part.exists(),"missing");
        if(kind.equals("append")){
            long offset=q.getLong("offset");
            byte[] data=Base64.decode(q.getString("data"),Base64.NO_WRAP);
            require(offset==part.length()&&data.length>0&&data.length==Math.min(BLOCK,size-offset),"changed");
            try(FileOutputStream file=new FileOutputStream(part,true)){file.write(data);}
            return out.put("offset",part.length());
        }
        require(kind.equals("commit")&&size==part.length(),"invalid");
        if(!hash.equals(checksum(new FileInputStream(part)))){part.delete();throw new Failure("changed");}
        require(epoch==generation&&!children(parent).containsKey(name),"exists");
        Uri result=DocumentsContract.createDocument(resolver(),parent,"application/octet-stream",name);
        require(result!=null,"io");
        try{
            try(InputStream in=new FileInputStream(part);OutputStream file=resolver().openOutputStream(result,"wt")){
                byte[] buffer=new byte[65536];
                for(int n;(n=in.read(buffer))!=-1;){
                    require(epoch==generation,"closed");
                    file.write(buffer,0,n);
                }
            }
            require(checksum(resolver().openInputStream(result)).equals(hash),"changed");
        }catch(Exception e){
            DocumentsContract.deleteDocument(resolver(),result);
            throw e;
        }
        part.delete();
        return out;
    }
}
