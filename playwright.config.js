const {defineConfig}=require('@playwright/test');
const port=Number(process.env.FIXTURE_PORT||3106);
module.exports=defineConfig({
 testDir:'test/browser',workers:1,use:{baseURL:`http://127.0.0.1:${port}`,viewport:{width:390,height:844}},
 webServer:{command:'node test/fixture-server.js',url:`http://127.0.0.1:${port}/api/products`,reuseExistingServer:false,timeout:60000},
 reporter:'list'
});
