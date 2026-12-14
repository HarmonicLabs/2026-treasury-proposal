import { Tx, ScriptDataHash, toHex } from "@harmoniclabs/buildooor";
import { readFile, writeFile } from "fs/promises";
import path from "path";

void async function main() {
    const exepectedHash = new ScriptDataHash("92a52603d5d6b12a6f8ccfa6fccc7a268a529569d1b1582c50339f74995bbad7");

    const fullPath = path.join( import.meta.url.slice( "file:".length ), "../../tx.unsigned" );

    const txJson = JSON.parse( await readFile( fullPath, "utf-8" ) );
    const wrongTx = Tx.fromCbor( txJson.cborHex );

    // const overwriteCurrentSlot = 194712406n;
    // const wrongCurrentSlot = wrongTx.body.validityIntervalStart ?? 0n;
    // const currentSlot = wrongCurrentSlot > overwriteCurrentSlot ? wrongCurrentSlot : overwriteCurrentSlot;
// 
    // const origninalIntervalLenght = (wrongTx.body.ttl ?? 0n) - wrongCurrentSlot;

    const nextTtl = wrongTx.body.ttl! + (60n * 60n * 12n); // add 12 hours
    
    console.log( "wrong hash", wrongTx.body.scriptDataHash?.toString() );
    const rightTx = new Tx({
        ...wrongTx,
        body: {
            ...wrongTx.body,
            ttl: nextTtl,
            scriptDataHash: exepectedHash
        }
    }, undefined);
    rightTx.cborRef = undefined;
    (rightTx.body as any).cborRef = undefined;

    console.log( "right hash", rightTx.body.scriptDataHash?.toString() );

    const prevCborHex = txJson.cborHex;
    const nextCborHex = toHex( rightTx.toCbor() );
    const nextTxJson = {
        ...txJson,
        cborHex: nextCborHex
    };

    console.log( rightTx.body.scriptDataHash?.toString() );
    console.log( exepectedHash.toString() );
    if( prevCborHex === nextCborHex ) throw new Error( "cbor hex is the same" );

    const sanityCheckTx = Tx.fromCbor( nextTxJson.cborHex );
    const sanityCheck = sanityCheckTx.body.scriptDataHash?.toString() === exepectedHash.toString();
    console.log( "sanity check:", sanityCheck );
    if( !sanityCheck ) throw new Error( "sanity check failed" );

    console.log( fullPath );
    await writeFile( fullPath, JSON.stringify( nextTxJson, undefined, 2 ), "utf-8" );

}();