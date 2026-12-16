/** Synthetic production-shaped scenarios. Never imports app.ts, copies customer
 * records, calls a payment provider or reads a production credential. */
import mongoose from 'mongoose';
import { randomBytes } from 'crypto';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { Vendor } from '@models/vendor.model';
import { Buyer } from '@models/buyer.model';
import { Event } from '@models/event.model';
import { EventStatus } from '@interfaces/event.interface';
import { PaymentMethod } from '@interfaces/ticket.interface';
import { TicketService } from '@services/ticket.service';
import { initializeGrowthRewards } from '@services/growthWallet/policy.service';

async function main() {
  if (process.env['NODE_ENV'] !== 'development' || process.env['GROWTH_REWARDS_ENABLED'] !== 'true') throw new Error('This seed is restricted to the enabled dev pilot');
  const uri=process.env['MONGODB_URI'];if(!uri)throw new Error('Explicit dev MONGODB_URI required');
  if(new URL(uri).pathname!=='/carrot-tickets-dev')throw new Error('Refusing a database other than carrot-tickets-dev');
  const accessPath=process.argv[2];if(!accessPath||!accessPath.startsWith('/private/tmp/'))throw new Error('Provide a private /private/tmp/ access-receipt path');
  mongoose.set('autoIndex',false);await mongoose.connect(uri);
  try{
    if(mongoose.connection.name!=='carrot-tickets-dev')throw new Error('Connected database is not the verified dev database');
    await initializeGrowthRewards();
    if(existsSync(accessPath)){
      const existing=JSON.parse(readFileSync(accessPath,'utf8'));
      if (existing.complete !== true) throw new Error('Previous seed did not finish; inspect the private receipt before any retry');
      const account=await Vendor.findById(existing.ownerId);
      if(!account||account.email!=='growth-dev-organiser@example.invalid')throw new Error('Existing receipt does not match the dev fixture owner');
      console.log(JSON.stringify({reused:true,ownerId:existing.ownerId,eventIds:existing.events.map((e:{id:string})=>e.id),sales:(existing.sales||[]).length}));return;
    }
    if(await Vendor.exists({email:'growth-dev-organiser@example.invalid'}))throw new Error('Fixture account already exists without its private receipt; refusing to reset credentials');
    const password=randomBytes(24).toString('base64url');
    const owner=await Vendor.create({email:'growth-dev-organiser@example.invalid',password,businessName:'DEV QA · Carrot Event Collective',businessType:'event_organizer',isVerified:true,verificationStatus:'verified',apps:{tickets:{enabled:true}},bio:'Synthetic dev-only organiser for Growth Wallet acceptance. No live customer data.'});
    const rival=await Vendor.create({email:'growth-dev-rival@example.invalid',password,businessName:'DEV QA · Other Organiser',businessType:'event_organizer',isVerified:true,verificationStatus:'verified',apps:{tickets:{enabled:true}}});
    const buyers=[];
    for(let i=1;i<=2;i++)buyers.push(await Buyer.create({email:`growth-dev-buyer-${i}@example.invalid`,password,name:`Dev Test Attendee ${i}`,emailVerifiedAt:new Date()}));
    const start=new Date(Date.now()+7*86400000);
    const makeEvent=async(vendorId:mongoose.Types.ObjectId,name:string,currency:'SZL'|'ZAR',prices:number[])=>Event.create({vendorId,name,description:'Synthetic dev acceptance event. No real tickets, payments or bookings.',venue:'Dev Test Events Centre',eventDate:start,startTime:start,endTime:new Date(start.getTime()+4*3600000),status:EventStatus.PUBLISHED,currency,organizerAbsorbsServiceFee:currency==='ZAR',ticketTypes:[{name:'General',price:prices[0],quantity:500,sold:0,reserved:0},{name:'VIP',price:prices[1],quantity:100,sold:0,reserved:0},{name:'Complimentary',price:0,quantity:100,sold:0,reserved:0}]});
    const concert=await makeEvent(owner._id,'DEV QA · City Music Night','SZL',[80,200]);
    const sport=await makeEvent(owner._id,'DEV QA · Weekend Sports Festival','ZAR',[150,300]);
    const rivalEvent=await makeEvent(rival._id,'DEV QA · Other Organiser Event','SZL',[60,120]);
    const receipt={complete:false,environment:'development',ownerId:String(owner._id),email:owner.email,password,rivalId:String(rival._id),rivalEmail:rival.email,buyerIds:buyers.map(b=>String(b._id)),events:[concert,sport,rivalEvent].map(e=>({id:String(e._id),name:e.name,vendorId:String(e.vendorId),currency:e.currency,tiers:e.ticketTypes.map(t=>({id:String(t._id),name:t.name,price:t.price}))})),sales:[] as Array<{id:string;name:string;ticketIds:string[]}>};
    writeFileSync(accessPath,JSON.stringify(receipt,null,2),{mode:0o600});
    const sell=async(event:typeof concert,name:string,lines:Array<{tier:number;quantity:number}>,buyerId?:string)=>{
      const result=await TicketService.sellTickets({vendorId:String(event.vendorId),eventId:String(event._id),soldBy:String(event.vendorId),soldByType:'vendor',paymentMethod:PaymentMethod.CASH,customerName:'Synthetic Dev Test Attendee',...(buyerId?{buyerId}:{}),lines:lines.map(l=>({ticketTypeId:String(event.ticketTypes[l.tier]!._id),quantity:l.quantity}))});
      receipt.sales.push({id:String(result.sale._id),name,ticketIds:result.tickets.map(t=>t.ticketId)});writeFileSync(accessPath,JSON.stringify(receipt,null,2),{mode:0o600});return result;
    };
    await sell(concert,'100 paid general tickets',[{tier:0,quantity:100}],String(buyers[0]!._id));
    await sell(concert,'Mixed paid basket',[{tier:0,quantity:4},{tier:1,quantity:2}],String(buyers[1]!._id));
    await sell(concert,'Complimentary tickets - no rewards',[{tier:2,quantity:2}]);
    const partial=await sell(concert,'Guest sale with partial refund',[{tier:0,quantity:5}]);
    await TicketService.refundTicket(partial.tickets[0]!.ticketId,String(owner._id),'Synthetic dev partial refund');
    await sell(sport,'ZAR event paid tickets',[{tier:0,quantity:3},{tier:1,quantity:2}],String(buyers[0]!._id));
    await sell(rivalEvent,'Other organiser isolation sale',[{tier:0,quantity:2}]);
    receipt.complete=true;writeFileSync(accessPath,JSON.stringify(receipt,null,2),{mode:0o600});
    console.log(JSON.stringify({environment:'development',synthetic:true,ownerId:receipt.ownerId,events:receipt.events.length,sales:receipt.sales.length,liveContactsCopied:false,paymentProviderCalled:false,credentialsPrinted:false}));
  }finally{await mongoose.disconnect();}
}
main().catch(error=>{console.error('Dev Growth Wallet seed failed:',error.message);process.exitCode=1;});
