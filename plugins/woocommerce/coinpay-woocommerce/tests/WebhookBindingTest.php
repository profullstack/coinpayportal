<?php
// Regression test for the payment binding fix (0.6.13): a signed webhook for a
// different (cheaper) payment carrying an order's metadata must not settle it.
// Run: php plugins/woocommerce/coinpay-woocommerce/tests/WebhookBindingTest.php
define('ABSPATH', '/');
$GLOBALS['orders'] = []; $GLOBALS['resp'] = null; $GLOBALS['input'] = '';
function __($s){return $s;} function add_action(){} function get_option(){return ['webhook_secret'=>'sek'];}
function status_header($c){} function nocache_headers(){}
class RespondDone extends Exception {}
function wp_send_json($b,$c){ $GLOBALS['resp']=[$c,$b]; }
class CoinPay_WC_Logger { static function __callStatic($n,$a){} }
class WC_Order { public $id,$key,$total,$cur,$meta=[],$status='pending',$notes=[];
 function __construct($id,$key,$total,$cur='USD'){$this->id=$id;$this->key=$key;$this->total=$total;$this->cur=$cur;}
 function get_id(){return $this->id;} function get_order_key(){return $this->key;} function get_total(){return $this->total;} function get_currency(){return $this->cur;}
 function get_meta($k){return $this->meta[$k]??'';} function update_meta_data($k,$v){$this->meta[$k]=$v;}
 function is_paid(){return in_array($this->status,['processing','completed']);} function needs_payment(){return !$this->is_paid();}
 function payment_complete($t=''){$this->status='processing';} function update_status($s,$n=''){$this->status=$s;$this->notes[]=$n;}
 function add_order_note($n){$this->notes[]=$n;} function save(){} }
function wc_get_orders($q){ foreach($GLOBALS['orders'] as $o) if(($o->meta['_coinpay_payment_id']??'')===$q['meta_value']) return [$o]; return []; }
function wc_get_order($id){ return $GLOBALS['orders'][$id]??false; }
function wc_get_order_id_by_order_key($k){ foreach($GLOBALS['orders'] as $o) if($o->key===$k) return $o->id; return 0; }
$base=dirname(__DIR__);
require __DIR__ . '/../lib/CoinPay/Webhook.php';
require __DIR__ . '/../lib/CoinPay/StatusMap.php';
// patch php://input: handler reads file_get_contents('php://input'); rewrite source to read global
$src=file_get_contents("$base/includes/class-coinpay-webhook-handler.php");
$src=str_replace("file_get_contents('php://input')","\$GLOBALS['input']",$src);
eval('?>'.$src);
function fire($pid,$meta,$usd,$n){ $body=json_encode(['id'=>'evt_'.$n,'type'=>'payment.confirmed','data'=>['payment_id'=>$pid,'status'=>'confirmed','amount'=>$usd,'amount_usd'=>$usd,'currency'=>'ETH','metadata'=>$meta]]);
 $GLOBALS['input']=$body; $_SERVER['HTTP_X_COINPAY_SIGNATURE']=\CoinPay\Webhook::sign($body,'sek'); CoinPay_WC_Webhook_Handler::handle(); return $GLOBALS['resp']; }
$fail=0; function check($c,$m){global $fail; echo ($c?"PASS ":"FAIL ").$m."\n"; if(!$c)$fail++;}
// victim $1000 order with its own stored payment
$v=new WC_Order(10,'wc_order_victim',1000.00); $v->meta['_coinpay_payment_id']='pay_real'; $GLOBALS['orders'][10]=$v;
// attack: attacker's $1 payment carrying victim metadata
$r=fire('pay_attacker',['order_id'=>'10','order_key'=>'wc_order_victim'],'1.00',1);
check($v->status==='pending','attack $1 payment with victim metadata does not complete order');
check($v->meta['_coinpay_payment_id']==='pay_real','stored payment id not overwritten');
check($r[1]['matched']===false,'attack ack matched=false');
// short real payment
$r=fire('pay_real',[],'500.00',2);
check($v->status==='on-hold','underpaid real payment -> on-hold');
// full real payment
$v->status='pending';
$r=fire('pay_real',[],'999.99',3);
check($v->status==='processing','full real payment completes (rounding tolerance)');
// order without stored payment id, matched by metadata only
$o=new WC_Order(11,'wc_order_x',50.0); $GLOBALS['orders'][11]=$o;
fire('pay_other',['order_id'=>'11','order_key'=>'wc_order_x'],'50.00',4);
check($o->status==='pending','metadata-only match never completes');
// EUR order with correct payment id, no usd compare
$e=new WC_Order(12,'k12',80.0,'EUR'); $e->meta['_coinpay_payment_id']='pay_eur'; $GLOBALS['orders'][12]=$e;
fire('pay_eur',[],'90.00',5); check($e->status==='processing','EUR order completes on bound payment');
exit($fail?1:0);
